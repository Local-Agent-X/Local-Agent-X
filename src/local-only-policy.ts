import { getRuntimeConfig } from "./config.js";
import type { LAXConfig } from "./types.js";
import { canonicalizeHost, isLoopbackAddress, isPrivateIPv4, isPrivateIPv6 } from "./security/layer/ip-classification.js";
import { destinationSpecsOf, hasCapability, policyRowOf, reachOf, type ToolRisk } from "./tool-registry.js";

export const LOCAL_ONLY_BLOCK_MESSAGE =
  "Blocked by strict local-only mode: only loopback network access and local models are allowed.";

export interface LocalOnlyDecision {
  allowed: boolean;
  reason?: string;
}

export function isLocalOnlyMode(config: Pick<LAXConfig, "localOnlyMode"> = getRuntimeConfig()): boolean {
  return config.localOnlyMode === true;
}

/**
 * A web URL whose request stays on this machine through ANY client: a loopback
 * address (ip-classification.ts), or the name `localhost`. The other loopback
 * alias names (localhost.localdomain, ip6-localhost, ip6-loopback) are left
 * out on purpose: most callers hand the URL to an ordinary HTTP client, which
 * resolves a name through the OS and the network, and only the two pinning
 * dialers (loopbackPinFor) make those names safe.
 */
export function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return false;
    const host = canonicalizeHost(url.hostname);
    return host === "localhost" || isLoopbackAddress(host);
  } catch {
    return false;
  }
}

/**
 * Loopback OR private-range (RFC1918/ULA/link-local…) endpoint URL — "is this
 * a machine the user runs themselves" for guard-rail TARGETING (local-model
 * token caps, degenerate-stream guards). NOT a security gate: unknown or
 * unparseable hosts classify as NOT local (fail toward "cloud, leave the
 * request untouched"), the opposite failure direction from the SSRF layer's
 * fail-closed classifiers this reuses. DNS names other than localhost — even
 * LAN ones like `myserver.lan` — classify as not local: never cap a hostname
 * we can't prove is private.
 */
export function isLoopbackOrPrivateUrl(value: string): boolean {
  if (isLoopbackUrl(value)) return true;
  let host: string;
  try {
    host = new URL(value).hostname;
  } catch {
    return false;
  }
  const bare = canonicalizeHost(host);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(bare)) return isPrivateIPv4(bare);
  if (bare.includes(":")) return isPrivateIPv6(bare);
  return false;
}

export function localProviderDecision(
  provider: string,
  config: Pick<LAXConfig, "localOnlyMode" | "ollamaUrl"> = getRuntimeConfig(),
  customBaseUrl?: string,
): LocalOnlyDecision {
  if (!isLocalOnlyMode(config)) return { allowed: true };
  if (provider === "local" && isLoopbackUrl(config.ollamaUrl)) return { allowed: true };
  if (provider === "custom" && customBaseUrl && isLoopbackUrl(customBaseUrl)) return { allowed: true };
  return { allowed: false, reason: LOCAL_ONLY_BLOCK_MESSAGE };
}

const NETWORK_RISKS: ReadonlySet<ToolRisk> = new Set(["network-read", "network-write", "external-comms"]);

/** Does this call leave the box, as its row describes the tool? A tool whose
 *  row's `reach` is indirect-network (a builder's installs, an update download,
 *  a subprocess outside the egress guard) always does. A tool addressed by URL
 *  is judged by where this call points (a loopback dev server is local); any
 *  other tool leaves when the io classes it as HTTP, it runs a shell (unless
 *  its reach is a local device), its risk is a network tier, or it delivers to a
 *  service or a person. A plugin tool hands its arguments to a program that may
 *  send them anywhere. Egress to the configured model (view_image,
 *  transcribe_media) is not judged here: the provider decision keeps that model
 *  local. */
export function localOnlyToolDecision(
  name: string,
  args: Record<string, unknown>,
  config: Pick<LAXConfig, "localOnlyMode"> = getRuntimeConfig(),
): LocalOnlyDecision {
  if (!isLocalOnlyMode(config)) return { allowed: true };
  const blocked = { allowed: false, reason: LOCAL_ONLY_BLOCK_MESSAGE };
  const reach = reachOf(name)?.kind;
  if (name.startsWith("mcp_") || reach === "indirect-network") return blocked;
  const row = policyRowOf(name);
  if (!row) return { allowed: true };
  const specs = destinationSpecsOf(name, args) ?? [];
  const site = specs.find((s) => s.to === "site");
  if (site) return typeof args[site.arg] === "string" && isLoopbackUrl(args[site.arg] as string) ? { allowed: true } : blocked;
  const page = specs.find((s) => s.to === "browser-page");
  if (page) {
    const target = page.arg ? args[page.arg] : undefined;
    return typeof target !== "string" || target === "" || isLoopbackUrl(target) ? { allowed: true } : blocked;
  }
  if (reach === "local-device") return { allowed: true };
  if (row.io === "http" || hasCapability(name, "shell") || NETWORK_RISKS.has(row.risk)) return blocked;
  if (specs.some((s) => s.to === "service" || s.to === "recipients" || s.to === "chat" || (s.to === "user" && s.message))) return blocked;
  return { allowed: true };
}

export function localOnlyRouteDecision(
  method: string,
  pathname: string,
  config: Pick<LAXConfig, "localOnlyMode"> = getRuntimeConfig(),
): LocalOnlyDecision {
  if (!isLocalOnlyMode(config)) return { allowed: true };
  if (pathname.startsWith("/api/auth/") || pathname.startsWith("/api/account/") || pathname === "/api/ai-connections" || pathname.startsWith("/api/ai-connections/")) {
    return { allowed: false, reason: LOCAL_ONLY_BLOCK_MESSAGE };
  }
  if (pathname.startsWith("/api/updates/")) return { allowed: false, reason: LOCAL_ONLY_BLOCK_MESSAGE };
  if (pathname === "/api/ollama/test-cloud") return { allowed: false, reason: LOCAL_ONLY_BLOCK_MESSAGE };
  if (method !== "GET" && (
    pathname.startsWith("/api/integrations") || pathname.startsWith("/api/mcp/servers") ||
    pathname.startsWith("/api/sync/") || pathname.startsWith("/api/telegram/") ||
    pathname.startsWith("/api/whatsapp/") || pathname.startsWith("/api/bot-channels/")
  )) return { allowed: false, reason: LOCAL_ONLY_BLOCK_MESSAGE };
  return { allowed: true };
}

type Teardown = () => void | Promise<void>;
const remoteTeardowns = new Map<string, Teardown>();

export function registerLocalOnlyTeardown(name: string, teardown: Teardown): () => void {
  remoteTeardowns.set(name, teardown);
  return () => remoteTeardowns.delete(name);
}

export async function activateLocalOnlyMode(): Promise<void> {
  await Promise.allSettled([...remoteTeardowns.values()].map((teardown) => teardown()));
  const [{ closeAllBrowsers }, { closeBrowserEgressProxy }, { closeAllVoiceSessions }, { MCPManager }, account] = await Promise.all([
    import("./browser/index.js"),
    import("./browser/egress-proxy.js"),
    import("./voice/audio-ws.js"),
    import("./mcp-client/index.js"),
    import("./broker-transport/account/runtime.js"),
  ]);
  account.stopBrokerPresence();
  closeAllVoiceSessions();
  MCPManager.getInstance().suspendForLocalOnly();
  await Promise.allSettled([closeAllBrowsers(), closeBrowserEgressProxy()]);
}

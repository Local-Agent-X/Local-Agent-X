import { EgressPolicyState } from "./egress-policy-state.js";
import type { BlockAction, SecurityDecision } from "../../types.js";
import { USER_HINTS } from "../../types.js";

import {
  LOCAL_SERVICE_RECOVERY,
  LOOPBACK_WAY_OUT,
  PRIVATE_ADDRESS_WAY_OUT,
  canonicalizeHost,
  isLanAddress,
  isLocalNetworkName,
  isPrivateIPv4,
  isPrivateIPv6,
  isLoopbackHost,
  LOOPBACK_HOSTNAMES,
  BLOCKED_HOSTNAMES,
} from "./ip-classification.js";
// The DNS-pin chokepoint lives in its own module (network-dns.ts); re-exported here so
// every existing `from "./network-policy.js"` import site keeps working.
import { resolveAndPinHost } from "./network-dns.js";
export { resolveAndPinHost } from "./network-dns.js";
import { manualRuntimeHostPorts, liveLocalServicePorts, isReservedLoopbackPort, reservedLoopbackPortRefusal } from "./security-config.js";
import { isAgentOriginPort } from "./agent-origin-port.js";
import { allowLocalPortAction, isThisMachineHost, loopbackServiceReachable } from "./loopback-grant.js";
import { endpointHostPort } from "../../local-runtimes/admission.js";
import { isLocalOnlyMode, isLoopbackUrl, LOCAL_ONLY_BLOCK_MESSAGE } from "../../local-only-policy.js";
import { isCloudMetadataHost, localNetworkDecision } from "./local-network-grant.js";


export type EgressMode = "permissive" | "strict";

// The host-list matcher lives in a leaf (host-list.ts) that tool-policy can
// import too; re-exported here for this module's existing importers.
import { matchEgressList } from "./host-list.js";
export { matchEgressList } from "./host-list.js";

/**
 * Map a BROWSER PAGE's request URL onto the protocol this policy speaks, so the
 * host/allowlist/mode rules decide it.
 *
 * evaluateWebFetch is http(s)-only because no agent TOOL speaks anything else —
 * correct for the tool path. Browser page egress reuses that same evaluator, so
 * pages inherited the restriction and every WebSocket a real site opens was
 * refused on protocol alone (2,473 denies vs 16 http on one dev box), breaking
 * live updates, chat widgets and streaming. A ws/wss hop is an ordinary request
 * to an ordinary host: normalize the scheme and let the SAME host policy rule on
 * it rather than forking a second protocol rule that would drift.
 *
 * The handshake URL still goes through the page-egress taint scan; only the
 * post-handshake FRAMES are invisible to it (documented residual in
 * page-egress-taint.ts, alongside the header-only and DNS-label channels).
 */
export function pageEgressPolicyUrl(url: string): string {
  if (url.startsWith("wss:")) return `https:${url.slice(4)}`;
  if (url.startsWith("ws:")) return `http:${url.slice(3)}`;
  return url;
}

/** A refused port on this machine carries the user's way out: allow the port
 *  (loopback-grant.ts allowLocalPortAction). Nothing for any other host. */
function thisMachinePortWayOut(host: string, port: string): { action: BlockAction } | Record<string, never> {
  const action = allowLocalPortAction(host, port);
  return action ? { action } : {};
}

export function evaluateWebFetch(
  egressAllowlist: ReadonlySet<string>,
  egressAllowlistConfigured: boolean,
  selfPort: string,
  url: string,
  egressMode: EgressMode = "permissive",
  localServicePorts: ReadonlySet<string> = new Set<string>(),
  manualHostPorts: ReadonlySet<string> = new Set<string>(),
): SecurityDecision {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { allowed: false, reason: "Blocked: invalid URL", userHint: USER_HINTS.network };
  }

  // Only allow http and https
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    // A local file is what the agent most often means: name the address that
    // opens one, or the refusal reads as "it can't be viewed" and the agent stops
    // (chat-mvk9jq7d, 2026-10-23: it wrote loogle.html and never saw it).
    const instead = parsed.protocol === "file:"
      ? ` A file in the workspace is served at http://127.0.0.1:${selfPort || "7007"}/files/<its path inside the workspace> — open that instead.`
      : "";
    return { allowed: false, reason: `Blocked: protocol ${parsed.protocol} not allowed (only http/https).${instead}`, userHint: USER_HINTS.network };
  }

  const host = canonicalizeHost(parsed.hostname);

  // Operator-added local runtime (settings.localRuntimes)? Normalized via the
  // admission gate's endpointHostPort so both sides match exactly. Exempts ONLY
  // the private-range blocks; blocked hostnames + metadata stay blocked.
  const hostPort = endpointHostPort(url);
  const operatorNamed = hostPort !== null && manualHostPorts.has(hostPort);

  // Strict local-only mode sits above the configurable egress policy. It is a
  // user-owned hard boundary: allow every literal loopback port (local apps,
  // Ollama, and the browser proxy remain useful) and reject every other host.
  if (isLocalOnlyMode()) {
    if (!isLoopbackUrl(parsed.href)) return { allowed: false, reason: LOCAL_ONLY_BLOCK_MESSAGE, userHint: USER_HINTS.network };
    // "Every loopback port" never includes the reserved ones (the in-app
    // browser's debugging endpoint, the MCP serve port), withheld from every agent path.
    if (isReservedLoopbackPort(parsed.port, String(selfPort || "7007"))) {
      return { allowed: false, reason: reservedLoopbackPortRefusal(parsed.port), userHint: USER_HINTS.network };
    }
    return { allowed: true, reason: "Loopback allowed by strict local-only mode" };
  }

  // Allow requests to the agent's own server BEFORE any other checks.
  // The agent needs to call its own API for settings, theme, orgs, etc. Both
  // of its listeners count: the UI origin redirects every app path to the
  // agent origin, which is how the agent looks at what it built.
  if (isLoopbackHost(host)) {
    const port = String(selfPort || "7007");
    if (parsed.port === port || (!parsed.port && port === "80")) {
      return { allowed: true, reason: "Self-call to own server" };
    }
    if (isAgentOriginPort(parsed.port)) {
      return { allowed: true, reason: "Self-call to own server (agent origin)" };
    }
  }

  // A local service the agent may reach (loopback-grant.ts, the grant the
  // shell rules read too): an operator-trusted port (a bridge or dev server
  // the agent started), or on a machine its operator declared disposable, any
  // port. This machine's destinations only — a literal 127.0.0.1/::1, one of
  // its fixed alias names, or a literal address this machine's own interfaces
  // hold (isThisMachineHost); no hostname is ever RESOLVED here, so
  // DNS-rebinding protection is untouched.
  if (isThisMachineHost(host) && loopbackServiceReachable(parsed.port || null, localServicePorts)) {
    const registered = parsed.port !== "" && localServicePorts.has(parsed.port);
    return { allowed: true, reason: registered ? "Allowed local service" : "Loopback service on a disposable sandbox" };
  }

  // Loopback reached by ALIAS NAME falls out here, and must be denied exactly as
  // its literal form is by the isPrivateIPv4/6 checks below — the two allows
  // above are the whole loopback grant. Without this explicit deny, taking
  // "localhost" out of BLOCKED_HOSTNAMES (see LOOPBACK_HOSTNAMES) would make
  // EVERY loopback port reachable by name, since a name is neither a dotted-quad
  // nor an encoded IP and would sail through to the permissive egress default.
  if (LOOPBACK_HOSTNAMES.has(host)) {
    return { allowed: false, reason: `Blocked: ${host}${parsed.port ? ":" + parsed.port : ""} is a loopback port that is neither this agent's own server nor a registered local service. ${LOOPBACK_WAY_OUT}`, userHint: USER_HINTS.network, recovery: LOCAL_SERVICE_RECOVERY, ...thisMachinePortWayOut(host, parsed.port) };
  }

  // Check blocked hostnames
  if (BLOCKED_HOSTNAMES.has(host)) {
    return { allowed: false, reason: `Blocked: ${host} is a blocked hostname (SSRF protection)`, userHint: USER_HINTS.network, recovery: LOCAL_SERVICE_RECOVERY };
  }

  // A device on the user's own network: refused until the user allows it.
  const localNetwork = operatorNamed ? null : localNetworkDecision(host, egressAllowlist);
  if (localNetwork) return localNetwork;

  // Check if it's a literal IP address
  // IPv4 — strict decimal only; octal (0177.0.0.1) and hex (0x7f.0.0.1) are blocked
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || /^0x[0-9a-f]/i.test(host) || /^0[0-7]+\./.test(host)) {
    if (isPrivateIPv4(host) && !operatorNamed) {
      return { allowed: false, reason: `Blocked: ${host} is a private/reserved IPv4 address. ${PRIVATE_ADDRESS_WAY_OUT}`, userHint: USER_HINTS.network, recovery: LOCAL_SERVICE_RECOVERY, ...thisMachinePortWayOut(host, parsed.port) };
    }
  }
  // Block hex integer IPs (e.g., 0x7f000001 = 127.0.0.1)
  if (/^0x[0-9a-f]+$/i.test(host)) {
    return { allowed: false, reason: `Blocked: hex-encoded IP address "${host}" (SSRF protection)`, userHint: USER_HINTS.network };
  }
  // Block long-form decimal IPs (e.g., 2130706433 = 127.0.0.1)
  if (/^\d{8,}$/.test(host)) {
    return { allowed: false, reason: `Blocked: decimal-encoded IP address "${host}" (SSRF protection)`, userHint: USER_HINTS.network };
  }

  // IPv6 (in URL, appears as [::1])
  if (host.startsWith("[") || host.includes(":")) {
    const cleanHost = host.replace(/^\[/, "").replace(/\]$/, "");
    if (host.startsWith("[") && !host.includes("]")) {
      return { allowed: false, reason: `Blocked: malformed IPv6 address brackets in ${host}`, userHint: USER_HINTS.network };
    }
    if (isPrivateIPv6(cleanHost) && !operatorNamed) {
      return { allowed: false, reason: `Blocked: ${host} is a private/reserved IPv6 address. ${PRIVATE_ADDRESS_WAY_OUT}`, userHint: USER_HINTS.network, recovery: LOCAL_SERVICE_RECOVERY, ...thisMachinePortWayOut(cleanHost, parsed.port) };
    }
  }

  // Cloud metadata. The user lifts it for the address and .internal names
  // through the local-network decision above; a local-runtime entry naming
  // a metadata address skips that decision and is refused here. One list
  // (isCloudMetadataHost), the one an approved MCP server's grant reads.
  if (isCloudMetadataHost(host)) {
    return { allowed: false, reason: `Blocked: ${host} is a cloud metadata endpoint`, userHint: USER_HINTS.network };
  }

  // Exact operator-named runtime endpoint: same carve-out semantics as the
  // loopback local-service allow above, strict mode included — admission.ts
  // routes LAX's own chat there, so the agent's HTTP tools must agree.
  if (operatorNamed) return { allowed: true, reason: `Allowed operator-added local runtime ${hostPort}` };

  // ── Egress policy ──
  // Permissive (default): all public hosts allowed. SSRF/private-IP/cloud-metadata
  // blocks above remain; allowlist (if present) gates secret-bearing requests
  // at the tool layer (web-tools.ts), not the network layer.
  //
  // Strict: deny-by-default; only allowlisted hosts pass. Missing file in
  // strict mode emits an actionable setup hint.
  if (egressMode === "strict") {
    if (!egressAllowlistConfigured) {
      return {
        allowed: false,
        reason: `Blocked: web access is strict and no site has been allowed yet, so ${host} was refused. The user can allow it from this block's notice or in Settings → Security → Web access (or switch the mode there).`,
        userHint: USER_HINTS.network,
        action: { kind: "allow-host", host },
      };
    }
    if (!matchEgressList(host, egressAllowlist)) {
      return {
        allowed: false,
        reason: `Blocked: ${host} is not on the web access allowlist (strict mode). The user can allow it from this block's notice or in Settings → Security → Web access.`,
        userHint: USER_HINTS.network,
        action: { kind: "allow-host", host },
      };
    }
  }

  return { allowed: true, reason: "Web fetch allowed" };
}

/** Egress policy config, in the shape evaluateWebFetch wants. */
export interface EgressConfig {
  allowlist: ReadonlySet<string>;
  configured: boolean;
  mode: EgressMode;
  localServicePorts: Set<string>;
  manualHostPorts: Set<string>;
}

// The allowlist and mode come from the one loader (security-config.ts, read
// through EgressPolicyState, which reloads when either file changes), the same
// one the SecurityLayer gate holds. This module used to parse both files itself
// on every call, a second reader that could drift from the gate's. Made on
// first use: egress-policy-state's imports reach back here while loading.
let egressState: EgressPolicyState | null = null;

/**
 * The current egress policy, for a check outside the pre-dispatch gate (a
 * cross-host redirect target, the connector proxy, the shell egress proxy, the
 * browser's egress worker): the allowlist and mode the gate decides on, plus
 * the live local-service ports.
 */
export function loadEgressConfig(): EgressConfig {
  egressState ??= new EgressPolicyState();
  const { allowlist, configured, mode } = egressState;

  // The same live derivation the pre-dispatch gate reads (security-config.ts
  // liveLocalServicePorts): configured ports, the ollama + discovered
  // local-runtime ports, dev servers and process_start listeners, minus the
  // reserved ports — so a redirect re-check here, the shell egress proxy and
  // the cages all agree with the gate. Manual runtime entries fold in as exact
  // host:port identities so operator-named (incl. LAN) endpoints agree too.
  const localServicePorts = liveLocalServicePorts();

  return { allowlist, configured, mode, localServicePorts, manualHostPorts: manualRuntimeHostPorts() };
}

/** The web-access allowlist alone, for a dialer's DNS pin (resolveAndPinHost's trusted names). */
export function currentEgressAllowlist(): ReadonlySet<string> {
  egressState ??= new EgressPolicyState();
  return egressState.allowlist;
}

/**
 * Re-run the egress policy against a single URL using the current on-disk
 * config. Used by the web-tools redirect loops to re-check a cross-host
 * redirect target against the egress allowlist BEFORE following it — the
 * pre-dispatch SecurityLayer gate only ever saw the INITIAL url, so without
 * this an allowlisted host could 302 to a non-allowlisted host in strict mode
 * (egress-allowlist bypass via redirect). Fails closed: any decision that
 * isn't `allowed` stops the redirect.
 *
 * selfPort defaults to "7007" (the SecurityLayer default) so a redirect that
 * loops back to our own server still resolves as a self-call.
 */
export function evaluateEgressForUrl(url: string, selfPort = "7007"): SecurityDecision {
  const cfg = loadEgressConfig();
  return evaluateWebFetch(
    cfg.allowlist,
    cfg.configured,
    selfPort,
    url,
    cfg.mode,
    cfg.localServicePorts,
    cfg.manualHostPorts,
  );
}

/**
 * The host strict web access refuses, the one the user can allow in Settings →
 * Security → Web access; null when nothing is refused, or refused for any
 * other reason. Given a URL, the policy decides it now (evaluateEgressForUrl);
 * given a refusal already made (a decision, or an EgressRedirectBlocked), its
 * way out is read. The local-network decision offers the same allow-host way
 * out in every mode (the cloud metadata address included), so a refusal of a
 * host on a private network is never read as the allowlist's.
 */
export function strictWebAccessRefusedHost(target: string | { allowed?: boolean; action?: BlockAction }): string | null {
  const refusal = typeof target === "string" ? evaluateEgressForUrl(target) : target;
  if (refusal.allowed || refusal.action?.kind !== "allow-host") return null;
  const host = canonicalizeHost(refusal.action.host);
  return isLanAddress(host) || isLocalNetworkName(host) ? null : refusal.action.host;
}


/**
 * Async SSRF check with DNS pinning.
 * Resolves hostname to IP and validates the resolved address.
 * Call this for actual network requests (not just policy check).
 */
export async function validateUrlWithDns(
  egressAllowlist: ReadonlySet<string>,
  egressAllowlistConfigured: boolean,
  selfPort: string,
  url: string,
  egressMode: EgressMode = "permissive",
  localServicePorts: ReadonlySet<string> = new Set<string>(),
  manualHostPorts: ReadonlySet<string> = new Set<string>(),
): Promise<SecurityDecision> {
  // First do the synchronous check
  const syncResult = evaluateWebFetch(egressAllowlist, egressAllowlistConfigured, selfPort, url, egressMode, localServicePorts, manualHostPorts);
  if (!syncResult.allowed) return syncResult;

  const parsed = new URL(url);
  const host = canonicalizeHost(parsed.hostname);

  // Skip DNS check for literal IPs (already validated above)
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) {
    return syncResult;
  }

  // Loopback ALIAS names are fully decided by the sync pass: it allowed this
  // exact host:port only as the agent's own server or a registered local
  // service, and denied every other loopback port. Resolving them here would
  // fail-closed on the loopback answer they exist to name and re-break the
  // false positive one layer down. Not a rebinding hole — rebinding is an
  // ATTACKER-controlled name resolving somewhere private, and those names are
  // not on this fixed list, so they still resolve and still get rejected.
  if (LOOPBACK_HOSTNAMES.has(host)) return syncResult;

  // DNS pinning: resolve the hostname and validate the actual IP. One source of
  // truth for the resolve + private-IP check lives in resolveAndPinHost.
  const pinned = await resolveAndPinHost(host, egressAllowlist);
  if (!pinned.ok) {
    return { allowed: false, reason: pinned.reason, userHint: USER_HINTS.network };
  }

  return { allowed: true, reason: "Web fetch allowed (DNS validated)" };
}

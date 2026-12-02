/**
 * The one reading of a remote MCP server entry from input nobody has checked
 * yet: the Settings route's body and an mcp_add_server call both come here,
 * so a remote server reaches mcp.json in one shape whichever of them adds it,
 * stamped with who added it.
 */
import { createHash } from "node:crypto";

import { isLoopbackUrl } from "../local-only-policy.js";
import { isAppHeldSecretName } from "../secrets.js";
import {
  LOOPBACK_HOSTNAMES, canonicalizeHost, isLanAddress, isLocalNetworkName, isPrivateIPv4, isPrivateIPv6,
} from "../security/layer/ip-classification.js";
import { isCloudMetadataHost } from "../security/layer/local-network-grant.js";
import { isThisMachineHost } from "../security/layer/loopback-grant.js";
import { MCP_SERVER_CATALOG } from "./catalog.js";
import type { MCPRemoteAuthConfig, MCPRemoteServerConfig, MCPRemoteTransportKind, MCPServerOrigin } from "./types.js";

const TRANSPORTS: readonly MCPRemoteTransportKind[] = ["streamable-http", "sse", "auto"];
/** An HTTP field name (RFC 9110 token). */
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** A vault secret's name, as `${secret:NAME}` spells it (placeholders.ts). */
const SECRET_NAME_RE = /^[A-Z0-9_]+$/;

export interface RemoteMcpServerInput {
  url?: unknown;
  transport?: unknown;
  headers?: unknown;
  auth?: unknown;
  peer?: unknown;
  tlsPin?: unknown;
}

/** A certificate's SHA-256 pin as a TLS socket reports it (`fingerprint256`): 32 hex pairs, colon-separated, uppercase. */
const TLS_PIN_RE = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/;

/**
 * Whitespace, control characters and invisible format characters (zero-width
 * spaces, bidi overrides and isolates, the byte-order mark). None belongs in an
 * address or a header value, and each can make the text a card shows read
 * differently from what is sent: the URL parser drops a line break or tab from
 * a path and encodes a space, so an address could carry a paragraph of prose,
 * and a bidi override reverses what follows it on screen.
 */
const DECEPTIVE_CHARS_RE = /[\s\p{Cc}\p{Cf}]/u;

/**
 * The host, canonicalized, when the address names a device on the local
 * network by how it is written: a literal address in the ranges such a device
 * holds (isLanAddress: private, shared, link-local, unique-local) or a name
 * only such a network answers (`.local`, `.lan`, `.internal`, `.home.arpa`).
 * Never a cloud metadata endpoint. Null for anything else; a public name that
 * resolves to such a device is not known here.
 */
export function localNetworkHost(hostname: string): string | null {
  const host = canonicalizeHost(hostname);
  if (isCloudMetadataHost(host)) return null;
  return isLanAddress(host) || isLocalNetworkName(host) ? host : null;
}

/**
 * The address whose origin an entry's requests may reach a device on the
 * local network at (canonicalFetch's allowPrivateOrigin), or undefined. An
 * address written as such a device gets it, whoever added it: the agent's
 * add went through a card that named it local. Any other name gets it only
 * when the user added it in Settings, and then it may resolve to a device on
 * the network; never a catalog vendor's host, which has no reason to, nor a
 * cloud metadata endpoint (canonicalFetch refuses one anyway). A
 * public name the agent added keeps the DNS-rebinding refusal: its card said
 * nothing about the local network.
 */
export function privateOriginGrant(config: Pick<MCPRemoteServerConfig, "url" | "origin">): string | undefined {
  let host: string;
  try { host = canonicalizeHost(new URL(config.url).hostname); } catch { return undefined; }
  if (localNetworkHost(host) !== null) return config.url;
  if (config.origin !== "operator" || isCloudMetadataHost(host)) return undefined;
  return MCP_SERVER_CATALOG.some(e => e.kind === "remote" && e.hosts.includes(host)) ? undefined : config.url;
}

/**
 * A host on this machine or at a reserved address, by how it is written: a
 * loopback name, a literal address this machine's interfaces hold, or a
 * literal address the SSRF classifiers (ip-classification.ts) call private
 * or reserved that is no local-network device. The URL parser has already
 * turned 0x7f000001, 2130706433 and 0177.0.0.1 into 127.0.0.1. A public name
 * that RESOLVES to a private address is not caught here; the transport sends
 * through canonicalFetch's guard (DNS pinning, private-IP block), which lets
 * only the server's own configured name answer with a local-network device.
 */
function namesThisMachineOrReservedHost(hostname: string): boolean {
  const host = canonicalizeHost(hostname);
  if (LOOPBACK_HOSTNAMES.has(host) || host.endsWith(".localhost") || isThisMachineHost(host)) return true;
  if (localNetworkHost(host) !== null) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return isPrivateIPv4(host);
  return host.includes(":") && isPrivateIPv6(host);
}

/**
 * A one-word host name (`https://intranet/`, `https://nas./`): no public DNS
 * name is a single label, so only a search domain or a local resolver can
 * answer it, and what answers is on the local network. An IPv6 literal is an
 * address, not a name, and is judged above. A dotted public name that
 * resolves to a private address is the transport's to stop, through
 * canonicalFetch's guard, as for namesThisMachineOrReservedHost.
 */
export function namesSingleLabelHost(hostname: string): boolean {
  const host = canonicalizeHost(hostname);
  return !host.includes(":") && !host.includes(".");
}

/**
 * The address checked and stored in its parsed form (`url.href`), so what a
 * status row, a log line and the approval card show is the address a transport
 * would contact. Input that does not already read as that form is refused, not
 * rewritten: a quietly corrected address is one the person adding it never
 * read. Then: https, or plain http only to this machine (a request to anywhere
 * else would carry its headers, credentials included, in the clear), and no
 * user:password part, since a credential belongs in a `${secret:NAME}` header
 * where the status row and the approval card never show its value. Nobody
 * adds a cloud metadata endpoint, where a cloud server hands out its own
 * credentials. The agent may not add a server on this machine or at a
 * reserved address: an address it chose could be LAX's own port or another
 * local service. The user may add one on this machine, in Settings. A device
 * on the local network either may add (the owner's ruling, 2026-11-30); the
 * agent's add goes to the user on a card that says the address is local
 * (mcp-admin-tools.ts), except by a one-word name, which says nothing about
 * where it is.
 */
function remoteUrl(value: unknown, origin: MCPServerOrigin): { url: string } | { error: string } {
  const raw = typeof value === "string" ? value.trim() : "";
  if (DECEPTIVE_CHARS_RE.test(raw)) return { error: "url must not contain spaces, line breaks, or invisible or direction-changing characters" };
  let url: URL;
  try { url = new URL(raw); } catch { return { error: "url must be a full address, e.g. https://mcp.example.com/mcp" }; }
  if (isCloudMetadataHost(canonicalizeHost(url.hostname))) {
    return { error: "url is a cloud metadata address, where a cloud server hands out its own credentials; no MCP server is added there" };
  }
  if (origin === "agent" && namesThisMachineOrReservedHost(url.hostname)) {
    return { error: "the agent cannot add a remote MCP server on this machine or at a reserved address; the user can add one on this machine in Settings" };
  }
  if (origin === "agent" && namesSingleLabelHost(url.hostname)) {
    return { error: "the agent cannot add a remote MCP server by a one-word host name, which only a local network resolves; give its full public name" };
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackUrl(url.href))) {
    return { error: "url must use https (plain http is allowed only to localhost)" };
  }
  if (url.username || url.password) return { error: "url must not carry a user name or password; put a credential in a header as ${secret:NAME}" };
  if (raw !== url.href) return { error: `url must be written exactly as it is read: ${url.href}` };
  return { url: url.href };
}

function remoteHeaders(value: unknown): { headers?: Record<string, string> } | { error: string } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) return { error: "headers must be an object of header name to value" };
  const headers: Record<string, string> = {};
  for (const [rawName, v] of Object.entries(value as Record<string, unknown>)) {
    const name = rawName.trim();
    if (!HEADER_NAME_RE.test(name)) return { error: `"${rawName}" is not a valid header name` };
    if (typeof v !== "string" || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v)) {
      return { error: `header "${name}" must be a single-line string with no control, line-separator or invisible characters` };
    }
    headers[name] = v;
  }
  return Object.keys(headers).length > 0 ? { headers } : {};
}

function remoteAuth(value: unknown): { auth?: MCPRemoteAuthConfig } | { error: string } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) return { error: "auth must be an object" };
  const input = value as Record<string, unknown>;
  if (input.type === "none") return { auth: { type: "none" } };
  if (input.type !== "oauth") return { error: "auth.type must be none or oauth" };
  const auth: MCPRemoteAuthConfig = { type: "oauth" };
  for (const key of ["scope", "clientId", "clientSecretRef", "issuer"] as const) {
    const v = input[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || !v.trim()) return { error: `auth.${key} must be a non-empty string` };
    auth[key] = v.trim();
  }
  if (auth.clientSecretRef && !SECRET_NAME_RE.test(auth.clientSecretRef)) {
    return { error: "auth.clientSecretRef names a saved secret (A-Z, 0-9, _), never the secret itself" };
  }
  // A sign-in's own entry is never a client secret: it would go to the token endpoint the server names.
  if (auth.clientSecretRef && isAppHeldSecretName(auth.clientSecretRef)) {
    return { error: "auth.clientSecretRef names one of Local Agent X's own sign-in entries, never a client secret; name the secret you saved for this client" };
  }
  if (auth.issuer && !/^https?:\/\/[^\s]+$/.test(auth.issuer)) return { error: "auth.issuer must be the authorization server's address, e.g. https://auth.example.com" };
  return { auth };
}

/**
 * Another Agent X this machine paired with (`peer` with its certificate's
 * `tlsPin`), or nothing. Only the user's side writes one (pairing, from
 * Settings): the agent never adds another Agent X. It is reached over https
 * by its pin with the key pairing kept (remote-transport-base.ts), so it
 * takes no header and no sign-in of its own, and a pin with no `peer` (or the
 * reverse) is refused rather than half-read.
 */
function remotePeer(input: RemoteMcpServerInput, origin: MCPServerOrigin, url: string): { tlsPin?: string } | { error: string } {
  if (input.peer === undefined && input.tlsPin === undefined) return {};
  if (origin === "agent") return { error: "the agent cannot add another Agent X; its owner pairs the two machines in Settings" };
  if (input.peer !== true || typeof input.tlsPin !== "string" || !TLS_PIN_RE.test(input.tlsPin)) {
    return { error: "peer and tlsPin go together, written by pairing: peer true and the other machine's certificate pin (32 hex pairs, colon-separated)" };
  }
  if (new URL(url).protocol !== "https:") return { error: "another Agent X is reached only over https, by the certificate it was paired with" };
  if (input.headers !== undefined || input.auth !== undefined) {
    return { error: "another Agent X is reached with the key pairing kept; it takes no headers or sign-in" };
  }
  return { tlsPin: input.tlsPin };
}

/** The remote entry `input` describes, as it is stored, or why it is refused. */
export function parseRemoteMcpServer(input: RemoteMcpServerInput, origin: MCPServerOrigin): { config: MCPRemoteServerConfig } | { error: string } {
  const url = remoteUrl(input.url, origin);
  if ("error" in url) return url;
  if (input.transport !== undefined && !TRANSPORTS.includes(input.transport as MCPRemoteTransportKind)) {
    return { error: "transport must be streamable-http, sse or auto" };
  }
  const headers = remoteHeaders(input.headers);
  if ("error" in headers) return headers;
  const auth = remoteAuth(input.auth);
  if ("error" in auth) return auth;
  const peer = remotePeer(input, origin, url.url);
  if ("error" in peer) return peer;
  const config: MCPRemoteServerConfig = { url: url.url, disabled: false, origin };
  if (input.transport !== undefined) config.transport = input.transport as MCPRemoteTransportKind;
  if (headers.headers) config.headers = headers.headers;
  if (auth.auth) config.auth = auth.auth;
  if (peer.tlsPin) Object.assign(config, { peer: true, tlsPin: peer.tlsPin });
  return { config };
}

/** The pin a paired Agent X's entry is reached by, or null for any other entry. */
export function pairedPeerPin(config: Pick<MCPRemoteServerConfig, "peer" | "tlsPin">): string | null {
  return config.peer === true && typeof config.tlsPin === "string" && TLS_PIN_RE.test(config.tlsPin) ? config.tlsPin : null;
}

/**
 * Why an entry already in mcp.json cannot be used, or null when it can. The
 * file is input nobody has checked either (a hand edit, a synced copy), so a
 * remote entry is read again under the rules of the adder its `origin` names
 * (the user's when it names none), and an entry naming both a command and a
 * url, or neither, is refused: it is listed with this reason and never
 * connected.
 */
export function storedMcpServerProblem(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "the entry is not an object";
  const entry = raw as Record<string, unknown>;
  if (entry.url !== undefined && entry.command !== undefined) return "the entry names both a command and a url; a server is one or the other";
  if (entry.url !== undefined) {
    const parsed = parseRemoteMcpServer(entry, entry.origin === "agent" ? "agent" : "operator");
    return "error" in parsed ? parsed.error : null;
  }
  if (typeof entry.command !== "string" || !entry.command.trim()) {
    return "the entry names neither a command (a local server) nor a url (a remote server)";
  }
  return null;
}

/**
 * What a remote server's tools are registered under as their source: a
 * different address, transport, auth or header (a header's secret by name,
 * never its value; a literal by its hash) is a different source, so what was
 * decided about the old one does not carry over. So is a paired Agent X's
 * certificate pin: a machine paired again is a new source. An entry that is
 * no paired machine hashes as it did before pins existed.
 */
export function remoteMcpSourceFingerprint(serverName: string, config: MCPRemoteServerConfig): string {
  const headers = Object.entries(config.headers ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => [name.toLowerCase(), createHash("sha256").update(value).digest("hex")]);
  const pin = pairedPeerPin(config);
  return createHash("sha256").update(JSON.stringify({
    serverName, url: config.url, transport: config.transport ?? "auto", headers, auth: config.auth ?? null,
    ...(pin ? { peer: true, tlsPin: pin } : {}),
  })).digest("hex");
}

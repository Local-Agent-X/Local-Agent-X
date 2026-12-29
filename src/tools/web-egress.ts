import { Agent, fetch as undiciFetch, Response, type FormData } from "undici";
import type { RequestInit as UndiciRequestInit, Response as UndiciResponse } from "undici";
import { getCommandedAgentToken, getInternalAgentToken } from "../rbac.js";
import { USER_HINTS, type BlockAction, type ToolResult } from "../types.js";
import { resolveAndPinHost, evaluateEgressForUrl, currentEgressAllowlist } from "../security/layer/index.js";
import { canonicalizeHost, isLanAddress, isLocalNetworkName, isLoopbackHost, loopbackPinFor } from "../security/layer/ip-classification.js";
import { isCloudMetadataHost } from "../security/layer/local-network-grant.js";
import { isThisMachineHost } from "../security/layer/loopback-grant.js";
import { loadEgressConfig } from "../security/layer/network-policy.js";
import { reservedLoopbackPorts } from "../security/layer/security-config.js";
import { isLocalOnlyMode } from "../local-only-policy.js";
import { assertSendAllowed, carriesPastedSecret } from "../net/egress-send.js";
import { fetchDeadline, type FetchDeadline } from "./fetch-deadline.js";
import { ownedLoopbackPortsCurrent } from "./owned-listeners.js";
import { onPinnedOrigin, pinnedOriginDispatcher, pinnedReachRefusal, type PinnedLookup, type PinnedOrigin } from "./web-egress-pinned-origin.js";

/** Browser-like identity for agent web fetches. Many commerce/price sites
 *  (PriceCharting, TCGplayer, eBay) reject a non-browser User-Agent with an
 *  immediate HTTP 400/403, so a fetch that presents as a real browser reaches
 *  far more sources. Single source of truth — point tool fetchers here instead
 *  of re-hardcoding a UA string inline. */
export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
export const BROWSER_ACCEPT_LANGUAGE = "en-US,en;q=0.9";

/** Thrown inside a redirect loop when a cross-host redirect target fails the
 *  egress policy re-check (strict-mode allowlist bypass via 302). Carries the
 *  policy reason so the tool can fail closed with an actionable message rather
 *  than a generic fetch error. */
export class EgressRedirectBlocked extends Error {
  /** The user's way out when the policy named one (a strict-mode host the user can allow). */
  readonly action?: BlockAction;
  constructor(public readonly blockedUrl: string, reason: string, action?: BlockAction) {
    super(reason);
    this.name = "EgressRedirectBlocked";
    this.action = action;
  }
}

/** The host a blocked URL named, for a tool's blocked result. */
export function blockedHostOf(e: EgressRedirectBlocked): string {
  try { return new URL(e.blockedUrl).hostname.toLowerCase(); } catch { return e.blockedUrl; }
}

/** A tool's result for a call the web-access policy refused with a way out
 *  (`e.action` set): the same blocked shape the dispatch gate emits for
 *  web_fetch, so the chat renders "Allow <host> & retry" off `clearable` and
 *  `host`. A tool whose destination is its own choice (a search provider, an
 *  image or video API) returns this, never a plain error. `alternative` is
 *  what the model can do instead, when the tool has something. */
export function egressBlockedResult(e: EgressRedirectBlocked, alternative?: string): ToolResult {
  const host = blockedHostOf(e);
  return {
    content: e.message,
    isError: true,
    status: "blocked",
    metadata: {
      layer: "security", clearable: e.action!.kind, host, userHint: USER_HINTS.network,
      recovery: `Web access does not allow ${host}. ${alternative ? `${alternative}, or tell` : "Tell"} the user: they can allow ${host} from the notice in chat and retry.`,
    },
  };
}

/** The web-access policy on the INITIAL destination of a canonicalFetch, for
 *  hostname targets: the same evaluateWebFetch the dispatch gate runs for
 *  web_fetch / http_request, so a tool whose destination is its own choice
 *  (web_search, image_search, image acquisition for a deck) answers to the
 *  strict-mode allowlist like every other off-box read. Literal-IP and
 *  loopback targets are decided by assertLiteralIpEgressAllowed, which needs
 *  the real runtime port. Throws EgressRedirectBlocked carrying the policy's
 *  action so the caller can offer "Allow <host> & retry". */
export function assertInitialEgressAllowed(url: string): void {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  } catch {
    throw new EgressRedirectBlocked(url, "Blocked: invalid URL (SSRF protection)");
  }
  if (isLiteralIpHost(host) || isLoopbackHost(host)) return;
  const decision = evaluateEgressForUrl(url);
  if (!decision.allowed) throw new EgressRedirectBlocked(url, decision.reason, decision.action);
}

/** Re-run the egress policy on a redirect target when it crosses to a new host.
 *  Same-host redirects are not re-checked HERE for the egress allowlist (it is
 *  host-scoped and the origin was already gated pre-dispatch). Throws
 *  EgressRedirectBlocked if the new host is denied. Note: literal-IP SSRF is NOT
 *  covered by this cross-host short-circuit — it is enforced separately by
 *  assertLiteralIpEgressAllowed on EVERY hop (see below). */
export function assertRedirectEgressAllowed(fromUrl: string, toUrl: string): void {
  if (new URL(fromUrl).host === new URL(toUrl).host) return;
  // Loopback targets are decided by assertLiteralIpEgressAllowed, which every
  // caller runs on this SAME hop — and which looks up the real runtime port.
  // This function can't (it's sync, config.js is an async import), so it would
  // evaluate a self-call against the hardcoded 7007 default and deny the agent
  // its own server on any non-default LAX_PORT. That default was the exact line
  // that killed `127.0.0.1:7007/apps/<id>/` → `localhost:<devPort>/…`: the
  // /apps reverse-proxy 302 is cross-host, so it landed here first. Deferring
  // instead of guessing removes the mismatch; the loopback grant is unchanged.
  try {
    if (isLoopbackHost(new URL(toUrl).hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase())) return;
  } catch { /* unparseable → fall through to the policy check, which fails closed */ }
  const decision = evaluateEgressForUrl(toUrl);
  if (!decision.allowed) {
    throw new EgressRedirectBlocked(toUrl, decision.reason, decision.action);
  }
}

/** Detect a literal IP host (IPv4 dotted-quad, or anything bracketed/colon-ish
 *  that the URL parser surfaced as an IPv6 literal). Hostnames go through the
 *  pinning dispatcher's connect.lookup; literals do NOT (undici skips the DNS
 *  lookup for an address), so they need a synchronous pre-connect SSRF check. */
function isLiteralIpHost(host: string): boolean {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");
}

/** Synchronous pre-connect SSRF check for LITERAL-IP destinations, run before
 *  the initial fetch AND before following every redirect (same-host included).
 *
 *  This closes a real gap: the pinning dispatcher validates SSRF inside
 *  connect.lookup, but undici never calls connect.lookup for a literal IP — it
 *  dials the address directly — so resolveAndPinHost's literal branch is dead
 *  for the dispatcher path. Without this guard a literal private/metadata/NAT64
 *  /6to4 destination (initial URL or a 302 Location, even to the same host)
 *  would connect unchecked. Reuses the canonical evaluateEgressForUrl path so
 *  the same isPrivate* rules apply on every hop. Throws EgressRedirectBlocked
 *  (fail-closed) so callers surface an actionable reason. */
export async function assertLiteralIpEgressAllowed(url: string): Promise<void> {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  } catch {
    throw new EgressRedirectBlocked(url, "Blocked: invalid URL (SSRF protection)");
  }
  // Loopback ALIAS names are checked here too, not left to the dispatcher: the
  // dispatcher's lookup short-circuits them (see createPinningDispatcher), so
  // this synchronous port-checked policy pass is their ONLY gate. Without it,
  // taking "localhost" off the hard blocklist would leave every loopback port
  // reachable by name through canonicalFetch — the sync gate is what keeps the
  // grant limited to the agent's own server + registered local services.
  if (!isLiteralIpHost(host) && !isLoopbackHost(host)) return; // hostname → covered by the pinning dispatcher
  // Use the real runtime port so a legitimate loopback self-call (which targets
  // 127.0.0.1:<configured-port>) is still recognised as a self-call and allowed;
  // fall back to evaluateEgressForUrl's 7007 default if config isn't loaded.
  let selfPort = "7007";
  try {
    const { getRuntimeConfig } = await import("../config.js");
    selfPort = String(getRuntimeConfig().port);
  } catch {}
  // A port a process the agent started holds is admitted on a current answer,
  // read without holding the server's thread (owned-listeners.ts).
  await ownedLoopbackPortsCurrent();
  const decision = evaluateEgressForUrl(url, selfPort);
  if (!decision.allowed) {
    throw new EgressRedirectBlocked(url, decision.reason, decision.action);
  }
}

/** Whether `url` reaches this server's own port: any loopback name or address
 *  (the pinning dispatcher dials every alias to the loopback literal) on the
 *  port the server listens on. URL.hostname keeps an IPv6 literal's brackets,
 *  so they are stripped before the loopback check. */
export async function reachesOwnServer(url: string): Promise<boolean> {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; } // the fetch reports a malformed URL
  if (!isLoopbackHost(parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase())) return false;
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const { getRuntimeConfig } = await import("../config.js");
  return port === String(getRuntimeConfig().port);
}

/** Auth header for a loopback self-call to our own server, or null for any
 *  external URL (so the token never leaks off-box). Always the least-privilege
 *  internal agent token: the server mints it at boot and hands it to every
 *  execution worker it starts (process-execution-backend.ts, the container
 *  bootstrap). A process that has none sends no credential at all and the
 *  server refuses the call — never the operator token, which would let the
 *  model inside that process reach declassify, the tool policy and the
 *  sandbox switches the agent role is denied. A call from a chat turn the
 *  owner commands (autonomy/agent-in-command.ts `commandedTurn`, judged by the
 *  caller) carries the commanded-agent token instead, the same role with the
 *  owner's own controls open (rbac-agent-denials.ts); a process that has none,
 *  an execution worker, sends the agent token. */
export async function selfCallAuthHeader(url: string, as: { commanded?: boolean } = {}): Promise<Record<string, string> | null> {
  if (!(await reachesOwnServer(url))) return null;
  const token = (as.commanded ? getCommandedAgentToken() : null) ?? getInternalAgentToken();
  return token ? { Authorization: `Bearer ${token}` } : null;
}

/** Callback shape undici's `connect.lookup` invokes — the array form, where a
 *  validated address is returned as `[{ address, family }]`. Typed locally
 *  because undici's `connect` lookup option carries the loose node:net
 *  signature and won't otherwise accept the array callback without a cast. */
type PinLookupCallback = (
  err: NodeJS.ErrnoException | null,
  addresses: { address: string; family: 4 | 6 }[],
) => void;

/** A dispatcher whose DNS lookup resolves, validates against SSRF/private-IP
 *  rules, and pins the socket to the validated IP — at connect time, so the
 *  IP that is checked is the IP that is dialed (no rebinding TOCTOU). Blocks
 *  the connection if resolveAndPinHost rejects.
 *
 *  IMPORTANT: this validates HOSTNAMES only. undici does not invoke
 *  connect.lookup for a literal IP destination — it dials the address
 *  directly — so the literal-IP branch here never runs for the dispatcher
 *  path. Literal-IP SSRF is therefore enforced synchronously before connect by
 *  assertLiteralIpEgressAllowed, called on the initial URL and every redirect
 *  hop. (The literal pass-through below remains for the rare case undici does
 *  hand us a literal, and to keep this dispatcher self-consistent.)
 *
 *  `approvedName`: a host name whose own approval lets it answer with a
 *  device on the local network (see pinningLookup). */
export function createPinningDispatcher(approvedName?: string): Agent {
  return new Agent({ connect: { lookup: pinningLookup(approvedName) } });
}

/** A LAN answer an approved name may give: never this machine's own address, never a cloud metadata endpoint. */
const approvedLanAnswer = (ip: string): boolean => !isThisMachineHost(ip) && !isCloudMetadataHost(canonicalizeHost(ip));

/**
 * The pinning dispatcher's connect-time lookup. Every name is resolved and
 * pinned by resolveAndPinHost; `approvedName` alone (canonicalFetch's
 * allowPrivateOrigin, the one host an approved MCP server was configured by)
 * may answer with a local-network address, and only that name: the exception
 * follows the spelling the user approved, never whatever else resolves there.
 */
export function pinningLookup(approvedName?: string): (hostname: string, opts: unknown, cb: PinLookupCallback) => void {
  return (hostname, _opts, cb) => {
    // A loopback alias name is PINNED to the literal loopback address rather
    // than resolved. Resolving would fail-closed on the loopback answer the
    // name exists to give (re-breaking the localhost:<devPort> fetch one
    // layer below the policy gate that just allowed it), and pinning to the
    // literal is strictly STRONGER than resolving: a poisoned hosts entry
    // cannot redirect these names off-box. Authorization already happened —
    // assertLiteralIpEgressAllowed runs the port-checked policy on these
    // names on the initial URL and every redirect hop.
    const bare = hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
    const loopback = loopbackPinFor(bare);
    if (loopback) {
      cb(null, [loopback]);
      return;
    }
    const lan = approvedName !== undefined && canonicalizeHost(hostname) === approvedName ? approvedLanAnswer : undefined;
    resolveAndPinHost(hostname, currentEgressAllowlist(), lan).then((r) => {
      if (!r.ok) { cb(new Error(r.reason), []); return; }
      if (r.pin === null) {
        const family = hostname.includes(":") ? 6 : 4;
        cb(null, [{ address: hostname, family }]);
      } else {
        cb(null, [{ address: r.pin.address, family: r.pin.family }]);
      }
    }).catch((e) => cb(e instanceof Error ? e : new Error(String(e)), []));
  };
}

const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "api-key", "private-token"]);

/** A request header that carries a credential: the named ones and anything
 *  ending in -token or -key (x-api-key, x-auth-key, x-api-token, …). An
 *  Idempotency-Key is a retry handle, not a credential. Both redirect loops
 *  that follow a hop to another origin (http_request, canonicalFetch) drop
 *  these, as a browser does. */
export function isCredentialHeader(name: string): boolean {
  const n = name.toLowerCase();
  if (CREDENTIAL_HEADERS.has(n)) return true;
  if (n.endsWith("idempotency-key")) return false;
  return /-(token|key)$/.test(n);
}

export interface CanonicalFetchOptions {
  /** Request headers (merged as-is; no secret resolution here). */
  headers?: Record<string, string>;
  /** Per-request timeout in ms (default 30s). With `idleTimeoutMs` it covers
   *  only connecting and the response headers, every redirect hop included. */
  timeoutMs?: number;
  /** For a streamed body (server-sent events, a Streamable HTTP MCP session):
   *  once the headers are in, the request lives as long as the caller reads a
   *  chunk at least every this many ms, instead of dying at `timeoutMs`. A
   *  caller that stops reading for this long has the request aborted too
   *  (fetch-deadline.ts). Unset, the whole request answers to `timeoutMs`. */
  idleTimeoutMs?: number;
  /** Max redirect hops to follow before failing (default 5). */
  maxRedirects?: number;
  /** A caller's abort (a tool's own deadline), combined with the timeout. */
  signal?: AbortSignal;
  /** HTTP method (default GET) and body, for provider API calls (image/video
   *  generation). Neither changes the SSRF checks; a redirect re-sends both.
   *  A multipart body must be undici's own FormData (Node's global one is not
   *  recognized by this fetch). */
  method?: string;
  body?: string | FormData;
  /** The base URL of a local service the OPERATOR configured for this tool
   *  (config.json's image or video server). A request to that exact loopback
   *  origin is not refused for being outside the agent's loopback grant: the
   *  grant governs what the model may reach, and the model chose neither this
   *  service nor its address. Set only from configuration, never from a
   *  model's argument. A configured URL that is not loopback, a reserved port,
   *  and every redirect hop get the full policy. */
  operatorLocalService?: string;
  /**
   * The address of an MCP server the user approved (added in Settings, or the
   * agent's add through its approval card): requests to exactly its origin
   * (scheme, host and port) may reach a device on the local network (a
   * private, shared, link-local or unique-local address, or a `.local`-style
   * name), and a name it was configured by may resolve to one. Under strict
   * web access the allowlist still decides the host, and strict local-only
   * mode refuses it as any host off this machine. Never this machine (its
   * grant is operatorLocalService), never a cloud metadata endpoint, and
   * never any other origin: a redirect hop off it, to another private
   * address included, gets the full policy. Set only by the MCP remote
   * transports and that server's sign-in requests, from its stored entry.
   */
  allowPrivateOrigin?: string;
  /**
   * Another Agent X this machine paired with: every request to exactly this
   * origin goes over a TLS connection whose certificate is the pinned one,
   * compared when the handshake completes, before a byte of the request is
   * written; a connection showing any other certificate is closed unwritten
   * (PinnedCertificateChanged). A self-signed certificate is accepted by this
   * pin alone, never by its name or an authority, and no TLS session is
   * resumed, so every connection shows its certificate. The origin must be
   * https, and a request to its host over plain http is refused. Every other
   * check still runs (the private-address exception is allowPrivateOrigin's).
   * Set only by the MCP remote transports, from a paired entry's `tlsPin`.
   */
  pinnedOrigin?: PinnedOrigin;
  /** Called with the target before a redirect to another origin is followed;
   *  throw to stop there, so nothing is sent to that origin (http_request: a
   *  secret the request carries is not approved at the new origin). */
  beforeCrossOriginRedirect?: (location: string) => void;
  /** The stored secrets' values this call was approved to send (http_request's
   *  {{SECRET_NAME}} placeholders, cleared by the destination ladder). The
   *  send-time judge does not count them as a secret leaving. */
  approvedSecretValues?: readonly string[];
}

/** Whether `url` is on the operator's configured local service (see
 *  CanonicalFetchOptions.operatorLocalService). */
function onOperatorLocalService(url: string, service: string | undefined): boolean {
  if (!service) return false;
  let target: URL;
  let base: URL;
  try { target = new URL(url); base = new URL(service); } catch { return false; }
  const host = base.hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  const port = base.port || (base.protocol === "https:" ? "443" : "80");
  return target.origin === base.origin && isLoopbackHost(host) && !reservedLoopbackPorts().has(port);
}

/**
 * The host `url` names when it is on the approved private origin (see
 * CanonicalFetchOptions.allowPrivateOrigin), canonicalized, or null: another
 * origin, this machine, or a cloud metadata endpoint is never on it.
 */
function approvedPrivateHost(url: string, approved: string | undefined): string | null {
  if (!approved) return null;
  let target: URL;
  let base: URL;
  try { target = new URL(url); base = new URL(approved); } catch { return null; }
  const host = canonicalizeHost(target.hostname);
  if (target.origin !== base.origin || isThisMachineHost(host) || isCloudMetadataHost(host)) return null;
  return host;
}

/**
 * Whether `url` is a local-network device on the approved private origin
 * that the policy checks would refuse as one, and need not: under permissive
 * web access it passes them. Under strict web access it is judged as any
 * host is, the allowlist deciding (an allowed device passes there too).
 * Under strict local-only mode it is judged as any host is too, and refused:
 * that boundary is the user's, above every grant.
 */
function privateDeviceApproved(url: string, approved: string | undefined): boolean {
  const host = approvedPrivateHost(url, approved);
  if (host === null || !(isLanAddress(host) || isLocalNetworkName(host))) return false;
  return !isLocalOnlyMode() && loadEgressConfig().mode !== "strict";
}

/** Refuses a hop that would reach the pinned server without its pin (web-egress-pinned-origin.ts pinnedReachRefusal). */
function assertPinnedReach(url: string, pinned: PinnedOrigin | undefined): void {
  const why = pinnedReachRefusal(url, pinned);
  if (why) throw new EgressRedirectBlocked(url, why);
}

/**
 * The dispatcher for one hop: the shared one, or, for a name on the approved
 * private origin, one whose DNS pin lets that exact name answer with a
 * device on the local network, or, for the pinned origin, one that dials only
 * its pinned certificate (with that same DNS pin; web-egress-pinned-origin.ts,
 * one per paired machine). One per name, kept like the shared one.
 */
const approvedNameDispatchers = new Map<string, Agent>();
function dispatcherFor(url: string, opts: Pick<CanonicalFetchOptions, "allowPrivateOrigin" | "pinnedOrigin">): Agent {
  const host = approvedPrivateHost(url, opts.allowPrivateOrigin);
  const approvedName = host === null || isLiteralIpHost(host) ? undefined : host;
  const pinned = onPinnedOrigin(url, opts.pinnedOrigin);
  if (pinned) return pinnedOriginDispatcher(pinned, `${new URL(url).origin}\n${approvedName ?? ""}`, pinningLookup(approvedName) as unknown as PinnedLookup);
  if (approvedName === undefined) return pinnedDispatcher();
  let d = approvedNameDispatchers.get(approvedName);
  if (!d) { d = createPinningDispatcher(approvedName); approvedNameDispatchers.set(approvedName, d); }
  return d;
}

/** Schemes a canonicalFetch is allowed to dial. A redirect that bounces to
 *  file:/data:/gopher:/etc. must fail closed — only http(s) goes through the
 *  pinning dispatcher's SSRF gate, so anything else is an egress bypass. */
function assertHttpScheme(url: string): void {
  let scheme: string;
  try {
    scheme = new URL(url).protocol;
  } catch {
    throw new EgressRedirectBlocked(url, "Blocked: invalid URL (SSRF protection)");
  }
  if (scheme !== "http:" && scheme !== "https:") {
    throw new EgressRedirectBlocked(url, `Blocked: scheme ${scheme} not allowed (SSRF protection)`);
  }
}

/** The ONE hardened, SSRF-pinned fetch used wherever an internal-kernel tool
 *  reaches the network without the dispatch-time evaluateWebFetch gate (e.g.
 *  content-tool image acquisition). Ties together the SAME exported primitives
 *  web_fetch / http_request use inline — createPinningDispatcher (DNS-pin +
 *  private-IP block at connect, no TOCTOU), assertLiteralIpEgressAllowed
 *  (synchronous literal-IP SSRF the dispatcher can't see) and
 *  assertRedirectEgressAllowed (cross-host allowlist re-check) — driven through
 *  a MANUAL per-hop redirect loop that re-validates EVERY hop (scheme +
 *  literal-IP + DNS-pin) before connecting. Fails CLOSED (throws
 *  EgressRedirectBlocked, or the dispatcher's connect error) on any disallowed
 *  host, bad scheme, or DNS failure for a non-loopback host.
 *
 *  Returns the final undici Response. The caller owns size/MIME/timeout-of-body
 *  concerns; this is purely the network + SSRF layer. */
// One long-lived dispatcher for every canonicalFetch. It must NOT be closed
// per-request: canonicalFetch returns the Response BEFORE the caller reads
// the body, and Agent.close() waits for in-flight streams — with an unread
// body stalled on flow-control backpressure, close() hung until the abort
// timer fired. Every image fetch over ~one buffer window "timed out after
// 8s" (2026-06-10: ytimg, Bing thumbnails, news CDNs — initially
// misdiagnosed as WAF tarpitting). The SSRF pin is per-CONNECT, so a shared
// pool revalidates DNS for every new connection; reuse is also faster.
let sharedDispatcher: Agent | null = null;
function pinnedDispatcher(): Agent {
  if (!sharedDispatcher) sharedDispatcher = createPinningDispatcher();
  return sharedDispatcher;
}

export async function canonicalFetch(
  url: string,
  opts: CanonicalFetchOptions = {},
): Promise<UndiciResponse> {
  const deadline = fetchDeadline(opts.timeoutMs ?? 30_000, opts.idleTimeoutMs, opts.signal);
  const r = await fetchEveryHop(url, opts, deadline.signal).catch((e: unknown) => { deadline.cancel(); throw e; });
  return withWatchedBody(r, deadline);
}

/** The response the caller reads: `r` itself, or, under an idle timeout, the
 *  same status, headers and URL over a body that restarts the idle timer on
 *  each chunk read. */
function withWatchedBody(r: UndiciResponse, deadline: FetchDeadline): UndiciResponse {
  // A Response cannot be constructed with a status outside 200-599 (a
  // non-standard server's), so such a reply is handed back as fetched, its
  // clock stopped, rather than throwing after its body was taken.
  if (r.status < 200 || r.status > 599) { deadline.watchBody(null); return r; }
  const body = deadline.watchBody(r.body);
  if (!body) return r;
  const watched = new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
  // A constructed Response has no URL of its own; callers read where the
  // request finally landed from it.
  Object.defineProperties(watched, { url: { value: r.url }, redirected: { value: r.redirected } });
  return watched;
}

/** The request and its redirect hops, each one checked before it is dialed. */
async function fetchEveryHop(url: string, opts: CanonicalFetchOptions, signal: AbortSignal): Promise<UndiciResponse> {
  const maxRedirects = opts.maxRedirects ?? 5;
  let currentUrl = url;
  const fetchOpts: UndiciRequestInit = {
    method: opts.method ?? "GET",
    body: opts.body,
    headers: opts.headers ?? {},
    signal,
    redirect: "manual",
    dispatcher: dispatcherFor(currentUrl, opts),
  };

  // Pre-connect checks on the INITIAL url: scheme, the web-access policy for
  // a hostname (strict-mode allowlist), and literal-IP SSRF (the pinning
  // dispatcher's connect.lookup never fires for a literal IP). An approved
  // MCP server's local-network device passes the last two (allowPrivateOrigin).
  assertHttpScheme(currentUrl);
  assertPinnedReach(currentUrl, opts.pinnedOrigin);
  if (!privateDeviceApproved(currentUrl, opts.allowPrivateOrigin)) {
    assertInitialEgressAllowed(currentUrl);
    if (!onOperatorLocalService(currentUrl, opts.operatorLocalService)) await assertLiteralIpEgressAllowed(currentUrl);
  }
  // The bytes themselves, judged before they leave (net/egress-send.ts).
  await assertSendAllowed(currentUrl, fetchOpts.body as string | FormData | undefined, opts.approvedSecretValues);
  let r = await undiciFetch(currentUrl, fetchOpts);

  let redirects = 0;
  while (r.status >= 300 && r.status < 400 && r.headers.get("location") && redirects < maxRedirects) {
    const location = new URL(r.headers.get("location")!, currentUrl).toString();
    // Validate the redirect target BEFORE following: scheme, cross-host egress
    // allowlist, and literal-IP SSRF on every hop (same-host included — a 302
    // to a literal private/metadata/NAT64/6to4 IP bypasses the dispatcher).
    // A hop is on the approved private origin or it gets the full policy: a
    // redirect to any other private address is refused as for any caller.
    assertHttpScheme(location);
    assertPinnedReach(location, opts.pinnedOrigin);
    if (!privateDeviceApproved(location, opts.allowPrivateOrigin)) {
      assertRedirectEgressAllowed(currentUrl, location);
      await assertLiteralIpEgressAllowed(location);
    }
    // A provider's bearer (an image API key, a subscription token) is for the
    // origin it was sent to: a hop to another origin goes without it, and the
    // caller may refuse the hop outright first.
    if (new URL(location).origin !== new URL(currentUrl).origin) {
      // Asked of the request as it was made: a hop on the way can have moved the
      // secret into the address, written another way.
      if (await carriesPastedSecret(url, opts.headers ?? {}, opts.body)) {
        // The new address can hold the secret itself, so only its origin is told.
        const { origin } = new URL(location);
        throw new EgressRedirectBlocked(origin, `Not followed: the server redirected this request to ${origin}, and it carries a password or key the user pasted, which they said could go only to ${new URL(currentUrl).origin}. To send it there, make the request to that address, so the user is asked.`);
      }
      opts.beforeCrossOriginRedirect?.(location);
      fetchOpts.headers = Object.fromEntries(
        Object.entries(fetchOpts.headers as Record<string, string>).filter(([name]) => !isCredentialHeader(name)),
      );
    }
    // 303 See Other: the next hop is a GET, without the body.
    if (r.status === 303) {
      fetchOpts.method = "GET";
      fetchOpts.body = undefined;
    }
    currentUrl = location;
    fetchOpts.dispatcher = dispatcherFor(currentUrl, opts);
    await assertSendAllowed(currentUrl, fetchOpts.body as string | FormData | undefined, opts.approvedSecretValues);
    r = await undiciFetch(currentUrl, fetchOpts);
    redirects++;
  }
  return r;
}

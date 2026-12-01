/**
 * Where a remote MCP server sends a user to sign in, found the way the MCP
 * authorization spec lays out: the server's 401 names its protected-resource
 * metadata (RFC 9728, `WWW-Authenticate: Bearer resource_metadata=...`), or
 * it sits at the well-known address; that names the authorization server,
 * whose own metadata (RFC 8414, then OpenID Connect discovery) gives the
 * endpoints. Every request goes through canonicalFetch.
 *
 * What is refused, in this client's words:
 * - protected-resource metadata off the server's origin, or naming a
 *   resource that does not cover the server's address;
 * - an authorization server (or any endpoint it names) that is not https.
 *   One on this machine is reached only for a server the user added in
 *   Settings whose own address is on this machine (McpOAuthReach.localAllowed);
 *   one on a private network (a private, link-local or cloud-metadata address,
 *   a `.local` or one-word name) only for a server the user added on such a network
 *   (McpOAuthReach.lanAllowed), and then the web-access policy still decides,
 *   in its own words; the server's own origin on such a network, for any
 *   approved server, reached as its transport reaches it (allowPrivateOrigin);
 *   any other reserved address, and a `.localhost` name, never;
 * - metadata whose `issuer` is not the authorization server it was fetched
 *   for (RFC 8414 §3.3), with one narrow exception: the document read straight
 *   from the RFC 8414 address derived from a path-scoped issuer may name that
 *   issuer's bare origin;
 * - an authorization server that does not offer PKCE with S256.
 *
 * Under strict web access a host off the allowlist is never added here: the
 * error names the host to allow in Settings → Security → Web access. Only
 * that refusal is put that way: the local-network refusal, which carries the
 * same way out in every mode, says the host is on your local network. No
 * refusal is passed on in the policy's own words, which are the agent's.
 */
import { isLoopbackUrl } from "../local-only-policy.js";
import { readCappedText } from "../net/capped-body.js";
import { canonicalizeHost, isLanAddress, isLocalNetworkName, isPrivateIPv4, isPrivateIPv6 } from "../security/layer/ip-classification.js";
import { CLOUD_METADATA_ADDRESS } from "../security/layer/local-network-grant.js";
import { redactCredentials } from "../security/secrets/index.js";
import { canonicalFetch, EgressRedirectBlocked, blockedHostOf, assertInitialEgressAllowed, assertLiteralIpEgressAllowed } from "../tools/web-egress.js";
import { localNetworkHost, namesSingleLabelHost, privateOriginGrant } from "./remote-config.js";
import { PROTOCOL_VERSION, type MCPRemoteServerConfig } from "./types.js";

/** The most a metadata document may be. */
const METADATA_CAP_BYTES = 256 * 1024;
const METADATA_TIMEOUT_MS = 10_000;
/** The longest WWW-Authenticate header read. */
const CHALLENGE_MAX_CHARS = 4096;

/** A sign-in step failed: this client's words, for the user's Settings row. Never carries a token. */
export class McpOAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpOAuthError";
  }
}

/** Who may be reached while signing in to one server. */
export interface McpOAuthReach {
  /** The server's address, as stored. */
  serverUrl: string;
  /**
   * True only for a server the user added in Settings whose own address is
   * on this machine: then an authorization server on this machine may be
   * reached too, plain http included. Never for one the agent added.
   */
  localAllowed: boolean;
  /**
   * True only for a server the user added in Settings whose own address is
   * on a private network (privateNetworkHost): then an authorization server
   * on such a network may be tried too, as the web-access policy allows.
   */
  lanAllowed?: boolean;
  /** The server's own address when its origin may be a device on the local network, as its transport reaches it (remote-config.ts privateOriginGrant). */
  privateOrigin?: string;
}

/**
 * Whether a URL's host is on a private network: a private or link-local
 * address (the cloud metadata one included), or a name only such a network
 * answers (a `.local`-style suffix, or one word that only a search domain or
 * local resolver can answer).
 */
function privateNetworkHost(url: URL): boolean {
  const host = canonicalizeHost(url.hostname);
  return isLanAddress(host) || isLocalNetworkName(host) || (namesSingleLabelHost(host) && !isLoopbackUrl(url.href));
}

/** Whether `value` is on the server's own origin and that origin is a device on the local network (remote-config.ts localNetworkHost). */
function onServerPrivateOrigin(value: string, reach: McpOAuthReach): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.origin === new URL(reach.serverUrl).origin && localNetworkHost(url.hostname) !== null;
}

/** A literal address no public service lives at (this network, multicast, documentation, reserved). */
function reservedAddress(url: URL): boolean {
  const host = canonicalizeHost(url.hostname);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isPrivateIPv4(host);
  return host.includes(":") && isPrivateIPv6(host);
}

export function mcpOAuthReach(config: Pick<MCPRemoteServerConfig, "url" | "origin">): McpOAuthReach {
  let lan = false;
  try { lan = privateNetworkHost(new URL(config.url)); } catch { /* not an address: no network of its own */ }
  return {
    serverUrl: config.url, localAllowed: config.origin === "operator" && isLoopbackUrl(config.url), lanAllowed: config.origin === "operator" && lan,
    privateOrigin: privateOriginGrant(config),
  };
}

/** What a 401's Bearer challenge says (RFC 6750 §3, RFC 9728 §5.1). */
export interface McpAuthChallenge {
  resourceMetadata?: string;
  scope?: string;
  error?: string;
}

/** The Bearer challenge in a WWW-Authenticate header, or null when it carries none. */
export function parseBearerChallenge(header: string | null | undefined): McpAuthChallenge | null {
  if (!header || header.length > CHALLENGE_MAX_CHARS) return null;
  const at = header.search(/(^|[\s,])bearer(\s|$)/i);
  if (at < 0) return null;
  const params: Record<string, string> = {};
  const re = /([A-Za-z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]+))/g;
  for (const m of header.slice(at).matchAll(re)) {
    const key = m[1].toLowerCase();
    if (!(key in params)) params[key] = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3];
  }
  const out: McpAuthChallenge = {};
  if (params.resource_metadata) out.resourceMetadata = params.resource_metadata;
  if (params.scope) out.scope = params.scope;
  if (params.error) out.error = params.error;
  return out;
}

/** The authorization server's metadata, as far as this client reads it. */
export interface McpAuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
}

export interface McpAuthDiscovery {
  /** The resource indicator (RFC 8707) tokens are asked for: the protected resource's own identifier. */
  resource: string;
  /** The authorization server, as the protected resource named it. */
  issuer: string;
  metadata: McpAuthServerMetadata;
  /** The scope to ask for: the challenge's, else every scope the resource lists; absent when neither names one. */
  scope?: string;
}

/** Why an endpoint may not be used for this server's sign-in, or null when it may. */
export function mcpOAuthEndpointProblem(value: string, reach: McpOAuthReach): string | null {
  let url: URL;
  try { url = new URL(value); } catch { return "is not a full address"; }
  if (url.username || url.password) return "carries a user name or password";
  if (isLoopbackUrl(url.href)) {
    if (!reach.localAllowed) return "is on this machine, which only a server you added in Settings on this machine may use";
    return url.protocol === "https:" || url.protocol === "http:" ? null : "is not http or https";
  }
  if (url.protocol !== "https:") return "does not use https";
  // A name under .localhost is this machine's (RFC 6761) without reading as loopback here: no sign-in server is one.
  if (canonicalizeHost(url.hostname).endsWith(".localhost")) return "is a name only this machine answers; no sign-in server uses one";
  // Never named, and never offered as something to allow: a server elsewhere chose it. The server's own origin is the one it was approved at.
  if (privateNetworkHost(url)) {
    return reach.lanAllowed || onServerPrivateOrigin(url.href, reach) ? null : "is on a private network, which only a server you added in Settings on that network may use";
  }
  return reservedAddress(url) ? "is a reserved address no sign-in server uses" : null;
}

function requireEndpoint(value: unknown, what: string, reach: McpOAuthReach): string {
  if (typeof value !== "string" || !value) throw new McpOAuthError(`The sign-in server's metadata names no ${what}`);
  const problem = mcpOAuthEndpointProblem(value, reach);
  if (problem) throw new McpOAuthError(`The sign-in server's ${what} ${problem}; refused`);
  return value;
}

/** A refusal the strict web-access allowlist made, as the user is told it; `after` says what follows allowing the host. */
export function strictWebAccessMessage(host: string, after = "then sign in again"): string {
  return `Web access allows only the sites you listed, and ${host} is not one of them. Allow ${host} in Settings → Security → Web access, ${after}.`;
}

/**
 * The host the strict web-access allowlist refused, or null for any other
 * refusal. The local-network decision offers the same allow-host way out in
 * every mode (the cloud metadata address included), so a refusal of a host on
 * a private network is never read as the allowlist's.
 */
function strictlyRefusedHost(e: EgressRedirectBlocked): string | null {
  if (e.action?.kind !== "allow-host") return null;
  const host = canonicalizeHost(e.action.host);
  return isLanAddress(host) || isLocalNetworkName(host) ? null : e.action.host;
}

/**
 * The host strict web access would refuse `url` for, or null when it would
 * not; any other refusal is the request's own to meet. A literal IP address,
 * which assertInitialEgressAllowed leaves to the fetch, is judged here too, so
 * a public one off the allowlist gets the same notice as a name; this machine
 * stays the fetch's to judge, as the sign-in's reach allows.
 */
export async function mcpOAuthStrictlyRefusedHost(url: string): Promise<string | null> {
  try {
    assertInitialEgressAllowed(url);
    if (!isLoopbackUrl(url)) await assertLiteralIpEgressAllowed(url);
    return null;
  } catch (e) {
    return e instanceof EgressRedirectBlocked ? strictlyRefusedHost(e) : null;
  }
}

/**
 * Throws McpOAuthError naming the host to allow, when strict web access would
 * refuse `url`; any other refusal as mcpOAuthRequestError puts it. A literal
 * IP address is judged as the fetch would judge it (as in
 * mcpOAuthStrictlyRefusedHost), so a public one off the allowlist is named
 * before the user is sent to approve, not after. A local-network endpoint on
 * the server's own origin is left to the fetch, which reaches it as the
 * transport does (allowPrivateOrigin); discovery has already reached it.
 */
export async function assertMcpOAuthEgress(url: string, reach?: McpOAuthReach): Promise<void> {
  if (reach && onServerPrivateOrigin(url, reach)) return;
  try {
    assertInitialEgressAllowed(url);
    if (!isLoopbackUrl(url)) await assertLiteralIpEgressAllowed(url);
  } catch (e) {
    throw mcpOAuthRequestError(e, url);
  }
}

/**
 * The canonicalFetch options every sign-in request shares: no hop off the
 * origin, this machine only as `reach` allows, and the server's own origin
 * reachable on the local network as its transport reaches it.
 */
export function mcpOAuthFetchOptions(url: string, reach: McpOAuthReach): {
  operatorLocalService?: string; allowPrivateOrigin?: string; maxRedirects: number; beforeCrossOriginRedirect: () => never;
} {
  return {
    operatorLocalService: reach.localAllowed && isLoopbackUrl(url) ? url : undefined,
    allowPrivateOrigin: reach.privateOrigin,
    maxRedirects: 3,
    beforeCrossOriginRedirect: () => { throw new McpOAuthError("A sign-in request was redirected to another origin; refused"); },
  };
}

/**
 * Any other web-access refusal, in the user's words: the policy's own text is
 * written for the agent ("start it with process_start"), so it is never
 * passed on. Where the host is, and the way out when the policy offers one.
 */
function webAccessRefusal(e: EgressRedirectBlocked): string {
  const host = blockedHostOf(e);
  if (e.action?.kind === "allow-host") {
    const where = canonicalizeHost(e.action.host) === CLOUD_METADATA_ADDRESS
      ? ", the cloud metadata address (on a cloud server it hands out the machine's own credentials),"
      : " on your local network";
    return `Web access does not reach ${host}${where} until you allow it: allow ${e.action.host} in Settings → Security → Web access, then sign in again`;
  }
  return isLoopbackUrl(e.blockedUrl)
    ? `Web access does not let this sign-in reach ${host} on this machine (only a server you added in Settings on this machine may sign in there); nothing was sent`
    : `Web access never reaches ${host}, a reserved address; nothing was sent`;
}

/** A request failure in words for the user: strict web access names its host; any other refusal says where the host is; anything else is masked. */
export function mcpOAuthRequestError(e: unknown, url: string): McpOAuthError {
  if (e instanceof McpOAuthError) return e;
  if (e instanceof EgressRedirectBlocked) {
    const strict = strictlyRefusedHost(e);
    return new McpOAuthError(strict ? strictWebAccessMessage(strict) : webAccessRefusal(e));
  }
  let host = url;
  try { host = new URL(url).host; } catch { /* named as given */ }
  const cause = (e as { cause?: unknown })?.cause;
  const text = cause instanceof Error ? cause.message : e instanceof Error ? e.message : String(e);
  return new McpOAuthError(`Could not reach ${host}: ${redactCredentials(text)}`);
}

interface MetadataRead {
  status: number;
  json: Record<string, unknown> | null;
  /** The address the document was read from, after any same-origin redirect. */
  finalUrl: string;
}

async function getMetadata(url: string, reach: McpOAuthReach): Promise<MetadataRead> {
  try {
    const r = await canonicalFetch(url, {
      headers: { Accept: "application/json", "MCP-Protocol-Version": PROTOCOL_VERSION },
      timeoutMs: METADATA_TIMEOUT_MS,
      ...mcpOAuthFetchOptions(url, reach),
    });
    if (!r.ok) { await r.body?.cancel(); return { status: r.status, json: null, finalUrl: r.url || url }; }
    const text = await readCappedText(r.body as unknown as ReadableStream<Uint8Array> | null, METADATA_CAP_BYTES);
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* judged below */ }
    return { status: r.status, json: json && typeof json === "object" && !Array.isArray(json) ? json as Record<string, unknown> : null, finalUrl: r.url || url };
  } catch (e) {
    throw mcpOAuthRequestError(e, url);
  }
}

/** The path of `url` with no trailing slash ("" for the root). */
function trimmedPath(url: URL): string {
  return url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
}

/** RFC 9728 §3.3: the resource must cover the server's address (same origin, a path prefix on a segment boundary). */
function resourceCovers(resource: string, serverUrl: string): boolean {
  let r: URL;
  let s: URL;
  try { r = new URL(resource); s = new URL(serverUrl); } catch { return false; }
  if (r.origin !== s.origin || r.search || r.hash) return false;
  const withSlash = (p: string): string => (p.endsWith("/") ? p : `${p}/`);
  return withSlash(s.pathname).startsWith(withSlash(r.pathname));
}

interface ProtectedResource {
  resource: string;
  authorizationServers: string[];
  scopes: string[];
}

/** The server's protected-resource metadata: from the challenge's address (same origin only), else the well-known ones; null when it publishes none. */
async function protectedResource(reach: McpOAuthReach, challenge: McpAuthChallenge | null): Promise<ProtectedResource | null> {
  const server = new URL(reach.serverUrl);
  let candidates: string[];
  if (challenge?.resourceMetadata) {
    let named: URL;
    try { named = new URL(challenge.resourceMetadata, server); } catch { throw new McpOAuthError("The server named its sign-in details at an address that is not one; refused"); }
    if (named.origin !== server.origin) throw new McpOAuthError("The server named its sign-in details on another origin; refused");
    candidates = [named.href];
  } else {
    const path = trimmedPath(server);
    candidates = [...(path ? [`${server.origin}/.well-known/oauth-protected-resource${path}`] : []), `${server.origin}/.well-known/oauth-protected-resource`];
  }
  for (const url of candidates) {
    const got = await getMetadata(url, reach);
    if (got.status === 404 && !challenge?.resourceMetadata) continue;
    if (!got.json) throw new McpOAuthError(`The server's sign-in details could not be read (HTTP ${got.status})`);
    const servers = Array.isArray(got.json.authorization_servers) ? got.json.authorization_servers.filter((s): s is string => typeof s === "string" && !!s) : [];
    if (servers.length === 0) throw new McpOAuthError("The server's sign-in details name no authorization server");
    const resource = typeof got.json.resource === "string" ? got.json.resource : reach.serverUrl;
    if (!resourceCovers(resource, reach.serverUrl)) throw new McpOAuthError("The server's sign-in details are for another resource; refused");
    const scopes = Array.isArray(got.json.scopes_supported) ? got.json.scopes_supported.filter((s): s is string => typeof s === "string") : [];
    return { resource, authorizationServers: servers, scopes };
  }
  return null;
}

/** RFC 8414 §3.1 and OpenID Connect discovery addresses for an issuer, in the order the MCP spec tries them. The first is the RFC 8414 one. */
function metadataUrls(issuer: URL): string[] {
  const path = trimmedPath(issuer);
  if (!path) return [`${issuer.origin}/.well-known/oauth-authorization-server`, `${issuer.origin}/.well-known/openid-configuration`];
  return [
    `${issuer.origin}/.well-known/oauth-authorization-server${path}`,
    `${issuer.origin}/.well-known/openid-configuration${path}`,
    `${issuer.origin}${path}/.well-known/openid-configuration`,
  ];
}

/** Whether two issuers are the same authorization server, compared as issuerKey does. */
export function sameMcpIssuer(a: string, b: string): boolean {
  return issuerKey(a) === issuerKey(b);
}

/** An issuer compared as RFC 8414 does, except that a bare origin with and without its root slash is the same issuer. */
function issuerKey(value: string): string {
  try {
    const u = new URL(value);
    return u.pathname === "/" && !u.search && !u.hash ? u.origin : value;
  } catch {
    return value;
  }
}

/**
 * Whether a document's `issuer` is the advertised one: equal, or the narrow
 * path-scoped case (read straight from the RFC 8414 address derived from the
 * advertised issuer, with no redirect, naming exactly its origin).
 */
export function mcpIssuerMatches(documentIssuer: unknown, advertised: string, readFrom: string, finalUrl: string): boolean {
  if (typeof documentIssuer !== "string") return false;
  if (issuerKey(documentIssuer) === issuerKey(advertised)) return true;
  const issuer = new URL(advertised);
  const derived = metadataUrls(issuer)[0];
  return !!trimmedPath(issuer) && readFrom === derived && finalUrl === derived && issuerKey(documentIssuer) === issuer.origin;
}

async function authorizationServer(issuerText: string, reach: McpOAuthReach): Promise<McpAuthServerMetadata> {
  const problem = mcpOAuthEndpointProblem(issuerText, reach);
  if (problem) throw new McpOAuthError(`The server's authorization server ${problem}; refused`);
  const issuer = new URL(issuerText);
  if (issuer.search || issuer.hash) throw new McpOAuthError("The server's authorization server is not a valid issuer (it has a query or fragment); refused");
  for (const url of metadataUrls(issuer)) {
    const got = await getMetadata(url, reach);
    if (got.status >= 400 && got.status < 500) continue;
    if (!got.json) throw new McpOAuthError(`The authorization server's metadata could not be read (HTTP ${got.status})`);
    if (!mcpIssuerMatches(got.json.issuer, issuerText, url, got.finalUrl)) {
      throw new McpOAuthError("The authorization server's metadata names a different issuer than the one the server sent you to; refused");
    }
    const methods = got.json.code_challenge_methods_supported;
    if (!Array.isArray(methods) || !methods.includes("S256")) {
      throw new McpOAuthError("The authorization server does not offer PKCE with S256, which sign-in requires; refused");
    }
    const authMethods = got.json.token_endpoint_auth_methods_supported;
    return {
      issuer: got.json.issuer as string,
      authorization_endpoint: requireEndpoint(got.json.authorization_endpoint, "authorization endpoint", reach),
      token_endpoint: requireEndpoint(got.json.token_endpoint, "token endpoint", reach),
      ...(got.json.registration_endpoint !== undefined ? { registration_endpoint: requireEndpoint(got.json.registration_endpoint, "registration endpoint", reach) } : {}),
      ...(Array.isArray(authMethods) ? { token_endpoint_auth_methods_supported: authMethods.filter((m): m is string => typeof m === "string") } : {}),
    };
  }
  throw new McpOAuthError("The authorization server publishes no metadata (RFC 8414 or OpenID Connect); sign-in cannot continue");
}

/**
 * Finds how to sign in to the server at `reach.serverUrl`, from the challenge
 * its 401 carried (or none). A server that publishes no protected-resource
 * metadata is taken as its own authorization server (the protocol's
 * 2025-03-26 shape). Bounded: at most two resource-metadata reads and three
 * authorization-server reads, none of them followed off its origin.
 */
export async function discoverMcpAuthorization(reach: McpOAuthReach, challenge: McpAuthChallenge | null): Promise<McpAuthDiscovery> {
  const prm = await protectedResource(reach, challenge);
  const issuer = prm?.authorizationServers[0] ?? new URL(reach.serverUrl).origin;
  const metadata = await authorizationServer(issuer, reach);
  const scope = challenge?.scope || (prm?.scopes.length ? prm.scopes.join(" ") : undefined);
  return { resource: prm?.resource ?? reach.serverUrl, issuer, metadata, ...(scope ? { scope } : {}) };
}

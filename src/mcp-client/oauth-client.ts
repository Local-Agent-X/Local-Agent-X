/**
 * The requests a remote MCP server's sign-in makes to its authorization
 * server, once discovery (oauth-discovery.ts) has found it: dynamic client
 * registration (RFC 7591) when no client was configured, the authorization
 * address the user's browser opens (authorization code with PKCE S256, the
 * `resource` indicator of RFC 8707), the code exchange, and the refresh.
 * Every request goes through canonicalFetch, never off the origin it was
 * sent to; the token requests share integrations/token-request.ts.
 *
 * Nothing here quotes a token, a client secret or the authorization server's
 * own error description: a failure names at most an error code from the
 * registered vocabulary (OAUTH_ERROR_CODES), never any other text the server
 * wrote, since a code-shaped string can be a secret the request carried.
 *
 * A token or client secret it is issued is kept only when it can be one: a
 * Bearer token, shaped like a credential (isCredentialShaped), and an access
 * token within RFC 6750's alphabet. Anything else is refused before it
 * reaches the vault. The shape rule is a heuristic: it refuses a one-letter
 * "token" or a lower-case path ("node_modules/.bin/tsc"), but text with a
 * capital or a digit can pass. The protection is that a kept value is masked
 * only where it matches exactly, and only by its own server's transport
 * (never registered app-wide). A client id it registers is bounded too
 * (MAX_CLIENT_ID_CHARS, printable ASCII), since it goes into the address the
 * user's browser opens and into the vault.
 *
 * A token endpoint that answers invalid_client no longer accepts the client
 * itself. One registered here is forgotten with its tokens, so the next
 * sign-in registers another. One the user configured is never discarded: a
 * failed code exchange says it was refused, and for a refused refresh
 * oauth-bearer.ts says where that shows.
 */
import { readCappedText } from "../net/capped-body.js";
import { canonicalFetch } from "../tools/web-egress.js";
import { strictWebAccessRefusedHost } from "../security/layer/index.js";
import { oauthAnswerObject, postTokenForm, type TokenAnswer, type TokenResult } from "../integrations/token-request.js";
import {
  type McpAuthDiscovery, McpOAuthError, type McpOAuthReach, mcpOAuthEndpointProblem, mcpOAuthFetchOptions, mcpOAuthRequestError,
  sameMcpIssuer, strictWebAccessMessage,
} from "./oauth-discovery.js";
import { type McpOAuthRecord, type McpOAuthSignIn, type McpOAuthVault, type McpTokenAuthMethod, dropMcpOAuth, loadMcpOAuth, saveMcpOAuth } from "./oauth-tokens.js";

/** The name this client registers under. */
const CLIENT_NAME = "Local Agent X";
const REGISTRATION_CAP_BYTES = 64 * 1024;
/**
 * The error codes a failure may quote (RFC 6749 §4.1.2.1 and §5.2, RFC 7591
 * §3.2.2, RFC 8707 §2); any other `error` reads as the HTTP status.
 */
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope", "invalid_target",
  "access_denied", "server_error", "temporarily_unavailable", "invalid_redirect_uri", "invalid_client_metadata",
]);
/** A refresh refused with one of these means the grant is gone: the user must sign in again. Any other refusal may pass. */
const GRANT_GONE_CODES: ReadonlySet<string> = new Set(["invalid_grant", "invalid_client", "unauthorized_client"]);
/**
 * The code that says the client itself is unknown or no longer valid (RFC 6749
 * §5.2). unauthorized_client is not one: it answers an authenticated client,
 * so one the server knows, that may not use this grant type, and registering
 * the same client again would change nothing.
 */
const CLIENT_REFUSED_CODE = "invalid_client";
/** A configured client the authorization server refused, in the user's words. */
export const MCP_CONFIGURED_CLIENT_REFUSED =
  `The authorization server refused the OAuth client configured for this server (${CLIENT_REFUSED_CODE}). Check auth.clientId and its client secret for this server in mcp.json, then sign in again`;
/** Google issues a refresh token only when asked for offline access, and again only with fresh consent. */
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com"]);
/**
 * What an issued token or client secret must look like: 16 to 4096 printable
 * ASCII characters with no space (RFC 6749's VSCHAR less the space, which no
 * issued credential uses). Each one kept is masked out of everything its
 * server sends back, so a one-letter "token" would garble every message, and
 * a sentence would hide that sentence.
 */
const CREDENTIAL_RE = /^[\x21-\x7e]{16,4096}$/;
/** The character kinds a credential mixes; ordinary text (a path, a host name, a word) uses one. */
const CREDENTIAL_KINDS: readonly RegExp[] = [/[a-z]/, /[A-Z]/, /[0-9]/];
/** The longest client id this client registers under, and its characters (printable ASCII, no space). */
const MAX_CLIENT_ID_CHARS = 512;
const CLIENT_ID_RE = /^[\x21-\x7e]+$/;
/** The shortest lifetime an access token is taken to have (expiresAt). */
const MIN_TOKEN_LIFETIME_S = 30;
const NOT_A_CREDENTIAL = "not 16 to 4096 printable characters with no space, mixing at least two of lower case, upper case and digits";

/** The client a sign-in goes through. */
export interface McpOAuthClient {
  clientId: string;
  clientSecret?: string;
  tokenAuth: McpTokenAuthMethod;
  /** Registered by this client (RFC 7591), rather than configured by the user. */
  registered: boolean;
  /** The redirect address a registered client was registered with. */
  redirectUri?: string;
}

/** How a client with a secret authenticates, by what the server says it takes. */
function secretMethod(supported: string[] | undefined, declared?: unknown): McpTokenAuthMethod {
  if (declared === "client_secret_basic" || declared === "client_secret_post") return declared;
  return supported && !supported.includes("client_secret_post") && supported.includes("client_secret_basic") ? "client_secret_basic" : "client_secret_post";
}

/** The client the user configured (`auth.clientId`, its secret from the vault): none registered. */
export function configuredMcpOAuthClient(discovery: McpAuthDiscovery, clientId: string, clientSecret: string | undefined): McpOAuthClient {
  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    tokenAuth: clientSecret ? secretMethod(discovery.metadata.token_endpoint_auth_methods_supported) : "none",
    registered: false,
  };
}

/** Registers this client with the authorization server for `redirectUri` (RFC 7591), as a public client using PKCE. */
export async function registerMcpOAuthClient(discovery: McpAuthDiscovery, redirectUri: string, reach: McpOAuthReach): Promise<McpOAuthClient> {
  const endpoint = discovery.metadata.registration_endpoint;
  if (!endpoint) {
    throw new McpOAuthError("The authorization server does not let clients register themselves. Register an app with it, then remove this server and add it again in Settings → Tools & Integrations → MCP Servers → Remote (URL) with that app's OAuth client ID (or set auth.clientId in mcp.json), and sign in again");
  }
  const body = JSON.stringify({
    client_name: CLIENT_NAME,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(discovery.scope ? { scope: discovery.scope } : {}),
  });
  let answer: Record<string, unknown> = {};
  let status: number;
  try {
    const r = await canonicalFetch(endpoint, {
      method: "POST", body, timeoutMs: 10_000,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      ...mcpOAuthFetchOptions(endpoint, reach),
    });
    status = r.status;
    let text = "";
    try { text = await readCappedText(r.body as unknown as ReadableStream<Uint8Array> | null, REGISTRATION_CAP_BYTES); } catch { /* judged below */ }
    answer = oauthAnswerObject(text);
  } catch (e) {
    throw mcpOAuthRequestError(e, endpoint);
  }
  if (status >= 200 && status < 300 && (typeof answer.client_id !== "string" || !answer.client_id)) {
    throw new McpOAuthError("The authorization server's answer to registering this client could not be read");
  }
  if (status < 200 || status >= 300 || typeof answer.client_id !== "string") {
    throw new McpOAuthError(`The authorization server refused to register this client (${errorCodeOf(answer.error) ?? `HTTP ${status}`})`);
  }
  if (answer.client_id.length > MAX_CLIENT_ID_CHARS || !CLIENT_ID_RE.test(answer.client_id)) {
    throw new McpOAuthError(`The authorization server registered this client under an id that is not one (over ${MAX_CLIENT_ID_CHARS} characters, or not printable with no space); refused`);
  }
  const secret = typeof answer.client_secret === "string" && answer.client_secret ? answer.client_secret : undefined;
  if (notACredential(secret)) throw new McpOAuthError(`The authorization server issued a client secret that is not one (${NOT_A_CREDENTIAL}); refused`);
  return {
    clientId: answer.client_id,
    ...(secret ? { clientSecret: secret } : {}),
    tokenAuth: secret ? secretMethod(discovery.metadata.token_endpoint_auth_methods_supported, answer.token_endpoint_auth_method) : "none",
    registered: true,
    redirectUri,
  };
}

/** The address the user's browser opens to approve the sign-in. */
export function mcpAuthorizationUrl(opts: {
  discovery: McpAuthDiscovery; client: McpOAuthClient; redirectUri: string; state: string; codeChallenge: string;
}): string {
  const url = new URL(opts.discovery.metadata.authorization_endpoint);
  const params: Record<string, string> = {
    response_type: "code",
    client_id: opts.client.clientId,
    redirect_uri: opts.redirectUri,
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: "S256",
    resource: opts.discovery.resource,
    ...(opts.discovery.scope ? { scope: opts.discovery.scope } : {}),
  };
  if (GOOGLE_ISSUERS.has(new URL(opts.discovery.issuer).origin)) Object.assign(params, { access_type: "offline", prompt: "consent" });
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

function errorCodeOf(value: unknown): string | undefined {
  return typeof value === "string" && OAUTH_ERROR_CODES.has(value) ? value : undefined;
}

/** A sign-in the authorization server's redirect refused (its `error`, quoted only from OAUTH_ERROR_CODES), in the user's words. */
export function mcpSignInRefusal(error: string | null): string {
  const code = errorCodeOf(error);
  return `The sign-in was not approved${code ? ` (${code})` : ""}; press Sign in again to try once more`;
}

/** An answer whose token_type is named and is not Bearer carries a token this client cannot send. */
function notBearer(answer: TokenAnswer): boolean {
  return answer.token_type !== undefined && (typeof answer.token_type !== "string" || answer.token_type.toLowerCase() !== "bearer");
}

/**
 * Whether `value` is shaped like an issued credential: CREDENTIAL_RE, mixing
 * at least two CREDENTIAL_KINDS. A random token of that length almost never
 * lacks a second kind; ordinary text with no space (`node_modules/.bin/tsc`,
 * `api.github.com/repos`) does.
 */
function isCredentialShaped(value: string): boolean {
  return CREDENTIAL_RE.test(value) && CREDENTIAL_KINDS.filter((kind) => kind.test(value)).length >= 2;
}

/**
 * Whether an issued value is not one this client keeps and sends
 * (isCredentialShaped). Absent is fine. An access token is not held to RFC
 * 6750's b64token: servers built on Cloudflare's OAuth provider issue
 * `user:grant:secret`, and any printable character but the space is safe in
 * an Authorization header (no CR or LF can reach it).
 */
function notACredential(value: string | undefined): boolean {
  if (value === undefined) return false;
  return !isCredentialShaped(value);
}

/** Why a token answer's tokens will not be kept (not Bearer, not credentials), or null when they may. */
function tokenAnswerProblem(access: string, answer: TokenAnswer, refresh: string | undefined): string | null {
  if (notBearer(answer)) return "a token that is not a Bearer token, which this client cannot send";
  return notACredential(access) || notACredential(refresh) ? `a token that is not one (${NOT_A_CREDENTIAL})` : null;
}

/** A token answer with a success status that carried no usable access token: unreadable, not refused. */
function unreadableSuccess(got: TokenResult): boolean {
  return !got.ok && got.status !== undefined && got.status >= 200 && got.status < 300;
}

/**
 * When an answer's access token expires, or null when it does not say. A
 * lifetime shorter than MIN_TOKEN_LIFETIME_S is taken as that: a token issued
 * (nearly) dead would otherwise be renewed before every request, while one
 * the server really refuses is handled, bounded, as a renewed token refused.
 */
function expiresAt(answer: TokenAnswer, now: number): number | null {
  return typeof answer.expires_in === "number" && answer.expires_in > 0 ? now + Math.max(answer.expires_in, MIN_TOKEN_LIFETIME_S) * 1000 : null;
}

/** A token request with the client's credentials put where its method says. */
function postAsClient(
  tokenEndpoint: string, form: Record<string, string>, client: Pick<McpOAuthClient, "clientId" | "clientSecret" | "tokenAuth">,
  reach: McpOAuthReach, approved: string[],
): Promise<TokenResult> {
  const secret = client.tokenAuth !== "none" ? client.clientSecret : undefined;
  const basic = secret && client.tokenAuth === "client_secret_basic" ? { clientId: client.clientId, clientSecret: secret } : undefined;
  const body = basic ? form : { ...form, client_id: client.clientId, ...(secret ? { client_secret: secret } : {}) };
  return postTokenForm(tokenEndpoint, body, {
    ...(basic ? { basic } : {}),
    approved: [...approved, ...(secret ? [secret] : [])],
    fetch: mcpOAuthFetchOptions(tokenEndpoint, reach),
  });
}

/**
 * The authorization server refused `client` itself (CLIENT_REFUSED_CODE): when
 * the server's kept sign-in went through that very client and it was
 * registered here, both are forgotten. True when they were; a configured
 * client, or a sign-in through another client, is left alone.
 */
export function forgetRefusedMcpClient(vault: McpOAuthVault, serverUrl: string, issuer: string, clientId: string): boolean {
  const kept = loadMcpOAuth(vault, serverUrl)?.record;
  if (!kept?.registered || kept.clientId !== clientId || !sameMcpIssuer(kept.issuer, issuer)) return false;
  dropMcpOAuth(vault, serverUrl);
  return true;
}

/**
 * Trades the authorization code for tokens and keeps them in the vault for
 * the (server, issuer) pair the discovery found. A token answer with no
 * access token is a failure.
 */
export async function exchangeMcpAuthorizationCode(opts: {
  reach: McpOAuthReach; discovery: McpAuthDiscovery; client: McpOAuthClient; code: string; redirectUri: string; verifier: string;
  vault: McpOAuthVault; now?: () => number;
}): Promise<McpOAuthRecord> {
  const { discovery, client } = opts;
  const got = await postAsClient(discovery.metadata.token_endpoint, {
    grant_type: "authorization_code", code: opts.code, redirect_uri: opts.redirectUri, code_verifier: opts.verifier, resource: discovery.resource,
  }, client, opts.reach, []);
  if (!got.ok && got.error === CLIENT_REFUSED_CODE) {
    if (!client.registered) throw new McpOAuthError(MCP_CONFIGURED_CLIENT_REFUSED);
    forgetRefusedMcpClient(opts.vault, opts.reach.serverUrl, discovery.issuer, client.clientId);
    throw new McpOAuthError(`The authorization server no longer accepts the client this app registered with it (${CLIENT_REFUSED_CODE}); press Sign in again to register a new one`);
  }
  if (!got.ok) {
    throw new McpOAuthError(got.error === "unreachable"
      ? "Could not reach the authorization server's token endpoint to finish the sign-in"
      : unreadableSuccess(got) ? "The authorization server's answer to the sign-in could not be read"
        : `The authorization server refused the sign-in (${errorCodeOf(got.error) ?? `HTTP ${got.status ?? "error"}`})`);
  }
  const refresh = typeof got.answer.refresh_token === "string" && got.answer.refresh_token ? got.answer.refresh_token : undefined;
  const problem = tokenAnswerProblem(got.accessToken, got.answer, refresh);
  if (problem) throw new McpOAuthError(`The authorization server issued ${problem}; refused`);
  const issuedAt = (opts.now ?? Date.now)();
  const record: McpOAuthRecord = {
    serverUrl: opts.reach.serverUrl,
    issuer: discovery.issuer,
    resource: discovery.resource,
    tokenEndpoint: discovery.metadata.token_endpoint,
    clientId: client.clientId,
    tokenAuth: client.tokenAuth,
    registered: client.registered,
    ...(client.redirectUri ? { redirectUri: client.redirectUri } : {}),
    ...(discovery.scope ? { scope: discovery.scope } : {}),
    expiresAt: expiresAt(got.answer, issuedAt),
    issuedAt,
  };
  saveMcpOAuth(opts.vault, record, { access: got.accessToken, refresh, clientSecret: client.registered ? client.clientSecret : undefined });
  return record;
}

export type McpRefreshResult =
  | { ok: true; access: string; refresh?: string; expiresAt: number | null; issuedAt: number }
  /**
   * `final`: the grant is gone (revoked, expired, client unknown); the user must sign in again. Otherwise it may work later.
   * `notice`: what the user can do about it, in their words (strict web access naming the host to allow).
   * `clientRefused`: the client itself is no longer accepted (CLIENT_REFUSED_CODE), not only the grant.
   */
  | { ok: false; final: boolean; reason: string; notice?: string; clientRefused?: boolean };

/**
 * One refresh-token grant at the token endpoint kept with the sign-in, for the
 * resource it was issued for. That endpoint is judged again first, as
 * discovery judged it: one this server may not use ends the sign-in, and one
 * strict web access refuses is never tried, with the host to allow.
 */
export async function requestMcpTokenRefresh(
  signIn: McpOAuthSignIn, clientSecret: string | undefined, reach: McpOAuthReach, now: () => number = Date.now,
): Promise<McpRefreshResult> {
  const { record, refresh } = signIn;
  if (!refresh) return { ok: false, final: true, reason: "no refresh token is kept" };
  const endpointProblem = mcpOAuthEndpointProblem(record.tokenEndpoint, reach);
  if (endpointProblem) return { ok: false, final: true, reason: `the token endpoint kept with the sign-in ${endpointProblem}` };
  const strict = strictWebAccessRefusedHost(record.tokenEndpoint);
  if (strict) return { ok: false, final: false, reason: `web access does not allow ${strict}`, notice: strictWebAccessMessage(strict, "and the sign-in is renewed within a minute") };
  const got = await postAsClient(record.tokenEndpoint, {
    grant_type: "refresh_token", refresh_token: refresh, resource: record.resource, ...(record.scope ? { scope: record.scope } : {}),
  }, { clientId: record.clientId, clientSecret, tokenAuth: record.tokenAuth }, reach, [refresh]);
  if (got.ok) {
    const next = typeof got.answer.refresh_token === "string" && got.answer.refresh_token ? got.answer.refresh_token : undefined;
    const problem = tokenAnswerProblem(got.accessToken, got.answer, next);
    if (problem) return { ok: false, final: true, reason: `the authorization server issued ${problem}` };
    const issued = now();
    return { ok: true, access: got.accessToken, ...(next ? { refresh: next } : {}), expiresAt: expiresAt(got.answer, issued), issuedAt: issued };
  }
  if (got.error === "unreachable") return { ok: false, final: false, reason: "the token endpoint could not be reached" };
  if (unreadableSuccess(got)) return { ok: false, final: false, reason: "the token endpoint's answer could not be read" };
  const code = errorCodeOf(got.error);
  // Only the codes that say the grant is gone are final; a firewall's 403 or a 408 may pass.
  if (!code || !GRANT_GONE_CODES.has(code)) return { ok: false, final: false, reason: `the token endpoint answered ${code ?? `HTTP ${got.status}`}` };
  return { ok: false, final: true, reason: `the authorization server refused the refresh (${code})`, clientRefused: code === CLIENT_REFUSED_CODE };
}

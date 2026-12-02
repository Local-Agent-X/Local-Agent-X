/**
 * Signing the user in to a remote MCP server, started only by the user from
 * Settings (never by the agent, never by a background job): find where the
 * server sends sign-ins (oauth-discovery.ts), pick or register the client
 * (oauth-client.ts), and hand back the address the user's browser opens. The
 * browser's redirect comes back to a loopback listener (src/auth/loopback-
 * callback.ts, shared with every other sign-in), which checks the state and
 * trades the code with the PKCE verifier (src/auth/pkce.ts). When no loopback
 * port can be bound, the user pastes the address the browser was sent to
 * instead, and the same checks run on it.
 *
 * One sign-in is in flight per server: starting another abandons it, even
 * when the two start at the same moment (only the newest keeps a listener).
 * Each lasts at most ten minutes, its state is single-use (a callback or paste
 * after it finished, or with another state, is refused), and its code is
 * exchanged once. A refusal carrying its state (the user pressed Deny) ends
 * it at once, in the user's words (mcpSignInRefusal).
 */
import { createHash, randomBytes } from "node:crypto";

import { LoopbackCallbackRefused, startLoopbackCallback, stateMatches, type CallbackResponse, type LoopbackCallback } from "../auth/loopback-callback.js";
import { generatePkce } from "../auth/pkce.js";
import { isAppHeldSecretName } from "../secrets.js";
import { canonicalFetch } from "../tools/web-egress.js";
import { forgetMcpRenewals } from "./oauth-bearer.js";
import {
  configuredMcpOAuthClient, exchangeMcpAuthorizationCode, mcpAuthorizationUrl, type McpOAuthClient, mcpSignInRefusal, registerMcpOAuthClient,
} from "./oauth-client.js";
import {
  assertMcpOAuthEgress, discoverMcpAuthorization, type McpAuthChallenge, type McpAuthDiscovery, McpOAuthError, type McpOAuthReach,
  mcpOAuthFetchOptions, mcpOAuthReach, mcpOAuthRequestError, parseBearerChallenge, sameMcpIssuer,
} from "./oauth-discovery.js";
import { bindMcpOAuthIssuer, configuredMcpClientSecret, dropMcpOAuth, loadMcpOAuth, mcpOAuthVault, type McpOAuthVault } from "./oauth-tokens.js";
import { PROTOCOL_VERSION, type MCPRemoteServerConfig } from "./types.js";

/** How long the user has to approve in the browser. */
export const MCP_SIGN_IN_TTL_MS = 10 * 60_000;
const CALLBACK_PATH = "/callback";

export interface McpSignInStatus {
  status: "waiting" | "done" | "failed";
  /** How the code comes back: the loopback redirect, or the user pasting the address. */
  mode?: "browser" | "paste";
  /** Why it failed, in this client's words. */
  error?: string;
}

interface Pending {
  status: McpSignInStatus;
  state: string;
  /** Cleared, as is the client's secret, once the sign-in ends: its code exchanged (finish), or failed or cancelled without one. */
  verifier: string;
  redirectUri: string;
  discovery: McpAuthDiscovery;
  client: McpOAuthClient;
  reach: McpOAuthReach;
  expiresAt: number;
  callback: LoopbackCallback<void> | null;
  /** True once a code was taken: the state is spent. */
  spent: boolean;
}

export interface McpSignInOptions {
  /** Called once the sign-in is kept, before it reads as done: the server is reconnected with it. */
  onSignedIn: () => void | Promise<void>;
  /** Test seams. */
  vault?: McpOAuthVault | null;
  callbackHost?: string;
  ttlMs?: number;
  now?: () => number;
}

const pending = new Map<string, Pending>();
/** Per server, which sign-in is the newest: a start that is no longer the newest when it is ready keeps nothing. */
const generations = new Map<string, number>();

function page(title: string, text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;color:#1a1a2e;background:#fff">`
    + `<h2>${title}</h2><p>${text}</p></body></html>`;
}
const html = (status: number, title: string, text: string): CallbackResponse => ({ status, contentType: "text/html", body: page(title, text) });

/**
 * The loopback port a sign-in asks for, so a registered client's redirect
 * usually stays the same between sign-ins: the one the client registered for
 * this server redirects to, else a stable port per server. Windows reserves
 * ranges of ports (Hyper-V, WSL, Docker: EACCES), so the stable port can be
 * unbindable on a machine; the listener then takes another, which becomes
 * the registered client's redirect, and asking for that one next time keeps
 * the client instead of registering a new one at every sign-in (the stable
 * port 49796 reserved on CI, 2026-12-02).
 */
function preferredPort(serverUrl: string, vault: McpOAuthVault): number {
  const kept = loadMcpOAuth(vault, serverUrl)?.record;
  const registered = kept?.registered && kept.redirectUri ? Number(new URL(kept.redirectUri).port) : 0;
  if (Number.isInteger(registered) && registered > 0) return registered;
  return 40_000 + (createHash("sha256").update(serverUrl).digest().readUInt16BE(0) % 20_000);
}

/** One unauthenticated request to the server's address: its status, and the challenge a 401 carries. */
async function probe(reach: McpOAuthReach, method: "POST" | "GET"): Promise<{ status: number; challenge: McpAuthChallenge | null }> {
  const body = method === "GET" ? undefined : JSON.stringify({
    jsonrpc: "2.0", id: "lax-sign-in", method: "initialize",
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "local-agent-x", version: "1" } },
  });
  try {
    const r = await canonicalFetch(reach.serverUrl, {
      method, body, timeoutMs: 10_000,
      headers: method === "GET" ? { Accept: "text/event-stream" } : { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      ...mcpOAuthFetchOptions(reach.serverUrl, reach),
    });
    await r.body?.cancel();
    return { status: r.status, challenge: r.status === 401 ? parseBearerChallenge(r.headers.get("www-authenticate")) : null };
  } catch (e) {
    throw mcpOAuthRequestError(e, reach.serverUrl);
  }
}

/**
 * The challenge the server's 401 carries; null when it asks for none. One
 * unauthenticated initialize; for an HTTP+SSE entry, or an address that
 * refuses that POST the way such a server does (400, 404, 405), the GET of
 * its event stream instead, where such a server checks the token.
 */
async function probeChallenge(reach: McpOAuthReach, transport: MCPRemoteServerConfig["transport"]): Promise<McpAuthChallenge | null> {
  if (transport !== "sse") {
    const post = await probe(reach, "POST");
    if (transport === "streamable-http" || ![400, 404, 405].includes(post.status)) return post.challenge;
  }
  return (await probe(reach, "GET")).challenge;
}

/** The client to sign in through: the configured one, the one registered before for this issuer and redirect, or a new registration. */
async function clientFor(config: MCPRemoteServerConfig, discovery: McpAuthDiscovery, redirectUri: string, reach: McpOAuthReach, vault: McpOAuthVault): Promise<McpOAuthClient> {
  if (config.auth?.clientId) {
    const ref = config.auth.clientSecretRef;
    if (ref && isAppHeldSecretName(ref)) throw new McpOAuthError(`auth.clientSecretRef names ${ref}, one of Local Agent X's own sign-in entries, never a client secret; name the secret you saved for this client`);
    const secret = configuredMcpClientSecret(vault, ref);
    if (ref && !secret) throw new McpOAuthError(`The client secret ${ref} named for this server is not in the vault; add it in Settings → Secrets`);
    return configuredMcpOAuthClient(discovery, config.auth.clientId, secret);
  }
  const prior = loadMcpOAuth(vault, config.url);
  if (prior?.record.registered && sameMcpIssuer(prior.record.issuer, discovery.issuer) && prior.record.redirectUri === redirectUri) {
    return { clientId: prior.record.clientId, ...(prior.clientSecret ? { clientSecret: prior.clientSecret } : {}), tokenAuth: prior.record.tokenAuth, registered: true, redirectUri };
  }
  return registerMcpOAuthClient(discovery, redirectUri, reach);
}

/**
 * Why the configured client may not sign in through `issuer`, or null when it
 * may: it belongs to `auth.issuer`, else to the issuer of its sign-in still
 * kept. Checked before anything is dropped or sent, so a server that moves its
 * sign-ins elsewhere never receives the configured client secret.
 */
function configuredIssuerProblem(config: MCPRemoteServerConfig, issuer: string, vault: McpOAuthVault): string | null {
  const auth = config.auth;
  if (!auth?.clientId) return null;
  const kept = loadMcpOAuth(vault, config.url)?.record;
  const pinned = auth.issuer ?? (auth.clientSecretRef && kept && !kept.registered && kept.clientId === auth.clientId ? kept.issuer : undefined);
  if (!pinned || sameMcpIssuer(pinned, issuer)) return null;
  return `This server now sends sign-ins to ${issuer}, not ${pinned}, where its configured client belongs; nothing was sent there. `
    + (auth.issuer ? "If the move is expected, change auth.issuer for this server in mcp.json, then sign in again" : "If the move is expected, sign out of this server first (or set auth.issuer in mcp.json), then sign in again");
}

/** The sign-in is over, one way or another: its PKCE verifier and any client secret are not kept in memory past it. */
function forgetSecrets(p: Pending): void {
  p.verifier = "";
  p.client = { ...p.client, clientSecret: undefined };
}

/** The sign-in failed (refused, timed out, cancelled, or its exchange failed): Settings says why, and it keeps no secret. */
function fail(p: Pending, error: string): void {
  p.status = { status: "failed", mode: p.status.mode, error };
  forgetSecrets(p);
}

/** Test seam: whether the sign-in kept for `serverName` still holds its PKCE verifier or a client secret; null when none is kept. */
export function mcpSignInHoldsSecrets(serverName: string): boolean | null {
  const p = pending.get(serverName);
  return p ? !!p.verifier || !!p.client.clientSecret : null;
}

/** Forgets a server's sign-in in flight, closing its listener; a start still on its way is outdated too. */
export function cancelMcpSignIn(serverName: string): void {
  generations.set(serverName, (generations.get(serverName) ?? 0) + 1);
  const p = pending.get(serverName);
  pending.delete(serverName);
  if (p) forgetSecrets(p);
  p?.callback?.close();
}

/** Trades a code for the sign-in in flight; the state is spent first, so a code is exchanged at most once. */
async function finish(p: Pending, code: string, vault: McpOAuthVault, opts: McpSignInOptions): Promise<void> {
  p.spent = true;
  try {
    await exchangeMcpAuthorizationCode({ reach: p.reach, discovery: p.discovery, client: p.client, code, redirectUri: p.redirectUri, verifier: p.verifier, vault, now: opts.now });
    // A new sign-in: what earlier renewals of this address counted against it no longer applies.
    forgetMcpRenewals(p.reach.serverUrl);
    // A reconnect that fails is the server's row's to show; the sign-in itself is kept.
    try { await opts.onSignedIn(); } catch { /* the row says why it is not connected */ }
    p.status = { status: "done", mode: p.status.mode };
  } catch (e) {
    fail(p, e instanceof McpOAuthError ? e.message : "The sign-in could not be finished");
    throw e;
  } finally {
    // Spent either way.
    forgetSecrets(p);
  }
}

/**
 * Starts signing in to the remote server `serverName` (its entry `config`).
 * Returns the address for the user's browser and how the code will come
 * back, or why it cannot start (strict web access names the host to allow).
 */
export async function startMcpSignIn(serverName: string, config: MCPRemoteServerConfig, opts: McpSignInOptions): Promise<{ authUrl: string; mode: "browser" | "paste" } | { error: string }> {
  const vault = opts.vault === undefined ? mcpOAuthVault() : opts.vault;
  if (!vault) return { error: "The vault is not open yet; try again in a moment" };
  cancelMcpSignIn(serverName);
  const generation = generations.get(serverName);
  const now = opts.now ?? Date.now;
  const reach = mcpOAuthReach(config);
  const state = randomBytes(24).toString("base64url");
  const { verifier, challenge } = generatePkce();
  let callback: LoopbackCallback<void> | null = null;
  try {
    const found = await discoverMcpAuthorization(reach, await probeChallenge(reach, config.transport));
    const discovery = config.auth?.scope ? { ...found, scope: config.auth.scope } : found;
    const pinned = configuredIssuerProblem(config, discovery.issuer, vault);
    if (pinned) throw new McpOAuthError(pinned);
    // A server now sending sign-ins elsewhere: the old issuer's long-lived credentials go first.
    bindMcpOAuthIssuer(vault, config.url, discovery.issuer);
    for (const url of [discovery.metadata.token_endpoint, discovery.metadata.registration_endpoint]) if (url) await assertMcpOAuthEgress(url, reach);
    let holder: Pending | null = null;
    callback = startLoopbackCallback<void>({
      host: opts.callbackHost ?? "127.0.0.1", port: preferredPort(config.url, vault), path: CALLBACK_PATH, state, portFallback: true,
      onInvalid: "ignore", label: `MCP server ${serverName} sign-in`, timeoutMs: opts.ttlMs ?? MCP_SIGN_IN_TTL_MS,
      successPage: page("Signed in", "You can close this tab and go back to Local Agent X."),
      invalidResponse: (why) => why.error && !why.stateMismatch
        ? html(403, "Sign-in not approved", "Local Agent X is not signed in to this server. You can close this tab; press Sign in again in Local Agent X to try once more.")
        : html(400, "This sign-in link is not the one Local Agent X is waiting for", "Go back to Local Agent X and press Sign in again."),
      exchangeFailedResponse: () => html(502, "The sign-in didn't finish", "Go back to Local Agent X to see why."),
      exchange: async (code) => {
        if (!holder) throw new McpOAuthError("The sign-in was not ready for its code");
        await finish(holder, code, vault, opts);
      },
    });
    let mode: "browser" | "paste" = "browser";
    let redirectUri: string;
    try {
      redirectUri = await callback.redirectUri;
    } catch {
      // No loopback port: the browser's redirect will not load, and the user pastes its address.
      callback = null;
      mode = "paste";
      redirectUri = `http://127.0.0.1:${preferredPort(config.url, vault)}${CALLBACK_PATH}`;
    }
    const client = await clientFor(config, discovery, redirectUri, reach, vault);
    // Another sign-in to this server started (or this one was cancelled) while this one got ready: the newest stands.
    if (generations.get(serverName) !== generation) {
      callback?.close();
      return { error: "A newer sign-in to this server was started; finish that one" };
    }
    const p: Pending = {
      status: { status: "waiting", mode }, state, verifier, redirectUri, discovery, client, reach,
      expiresAt: now() + (opts.ttlMs ?? MCP_SIGN_IN_TTL_MS), callback, spent: false,
    };
    holder = p;
    pending.set(serverName, p);
    // Refused, timed out, or ended by a paste or a new sign-in: only a sign-in still waiting reads as failed.
    callback?.result.catch((e: Error) => {
      if (p.status.status === "waiting" && !p.spent) fail(p, e instanceof LoopbackCallbackRefused ? mcpSignInRefusal(e.error) : e.message);
    });
    // A pasted sign-in has no listener to time it out: its secrets go when its time does, even with the panel closed.
    if (!callback) setTimeout(() => { if (p.status.status === "waiting" && !p.spent) fail(p, "The sign-in timed out"); }, opts.ttlMs ?? MCP_SIGN_IN_TTL_MS).unref();
    return { authUrl: mcpAuthorizationUrl({ discovery, client, redirectUri, state, codeChallenge: challenge }), mode };
  } catch (e) {
    callback?.close();
    return { error: e instanceof McpOAuthError ? e.message : mcpOAuthRequestError(e, config.url).message };
  }
}

/**
 * The user pasted the address their browser was sent back to (or just its
 * query). Exchanged only for the sign-in in flight, within its time, with its
 * exact state, and only once.
 */
export async function pasteMcpSignIn(serverName: string, pasted: string, opts: McpSignInOptions): Promise<{ ok: true } | { error: string }> {
  const vault = opts.vault === undefined ? mcpOAuthVault() : opts.vault;
  const p = pending.get(serverName);
  const now = opts.now ?? Date.now;
  if (!vault || !p || p.spent || p.status.status !== "waiting") return { error: "No sign-in is waiting for this server; press Sign in first" };
  if (now() > p.expiresAt) { fail(p, "The sign-in timed out"); return { error: "The sign-in timed out; press Sign in again" }; }
  const text = pasted.trim();
  let params: URLSearchParams;
  try { params = text.includes("?") ? new URL(text, "http://127.0.0.1").searchParams : new URLSearchParams(text); } catch { return { error: "Paste the whole address your browser was sent to" }; }
  const code = params.get("code");
  const ours = stateMatches(params.get("state"), p.state);
  // The authorization server refused this very sign-in: it ends, as its browser redirect would end it.
  if (ours && params.get("error")) {
    const refused = mcpSignInRefusal(params.get("error"));
    fail(p, refused);
    p.callback?.close();
    return { error: refused };
  }
  if (!code || !ours) return { error: "That address is not from this sign-in; press Sign in again and paste the new one" };
  p.spent = true;
  p.callback?.close();
  try {
    await finish(p, code, vault, opts);
    return { ok: true };
  } catch (e) {
    return { error: e instanceof McpOAuthError ? e.message : "The sign-in could not be finished" };
  }
}

/** Where the latest sign-in to a server stands; null when none ran. */
export function mcpSignInStatus(serverName: string, now: () => number = Date.now): McpSignInStatus | null {
  const p = pending.get(serverName);
  if (!p) return null;
  if (p.status.status === "waiting" && now() > p.expiresAt) fail(p, "The sign-in timed out");
  return p.status;
}

/** Signs the user out of a server: its tokens and registration are forgotten, and any sign-in in flight ends. */
export function signOutMcpServer(serverName: string, config: MCPRemoteServerConfig, vault: McpOAuthVault | null = mcpOAuthVault()): number {
  cancelMcpSignIn(serverName);
  forgetMcpRenewals(config.url);
  return dropMcpOAuth(vault, config.url);
}

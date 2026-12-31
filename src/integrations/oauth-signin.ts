/**
 * Signing a user in to an integration (Google): the OAuth authorization-code
 * grant with PKCE, through a loopback redirect on 127.0.0.1 (RFC 8252), the
 * flow the OpenAI and xAI sign-ins use (src/auth/pkce.ts,
 * src/auth/loopback-callback.ts).
 *
 * The route starts a sign-in and hands the authorize URL to the user's
 * browser; the user approves at the service; the service redirects to the
 * loopback listener, which trades the code for tokens. The refresh token is
 * kept in the vault and the access token renewed from it (app-tokens.ts);
 * who signed in and which optional access they granted are recorded on the
 * integration (registry.ts), and it is marked connected.
 *
 * A service that accepts only an https redirect (Facebook, Instagram, eBay)
 * sends the browser to the agentxos sign-in relay, which forwards it to the
 * same listener (signin-relay.ts). Meta's sign-ins, which have no refresh
 * token, are kept by meta-sign-in.ts.
 *
 * Built-ins only, and only the addresses a declaration ships: the exchange
 * sends a client secret to `tokenUrl`.
 */
import { randomBytes } from "node:crypto";
import { generatePkce } from "../auth/pkce.js";
import { startLoopbackCallback, type CallbackResponse, type LoopbackCallback } from "../auth/loopback-callback.js";
import { canonicalFetch } from "../tools/web-egress.js";
import { accountAuth, accountKeyFor } from "./accounts.js";
import { syncSignInMailbox } from "../tools/email-config.js";
import { keepAppToken, signInDigest, type AppTokenVault } from "./app-tokens.js";
import { keepMetaSignIn, revokeFacebook } from "./meta-sign-in.js";
import { clientAuth, oauthClientFor, type OAuthClient } from "./oauth-clients.js";
import { RELAY_CALLBACK_PATH, SIGN_IN_RELAY, relayState } from "./signin-relay.js";
import { lifetimeMs, postTokenForm } from "./token-request.js";
import type { IntegrationConfig, OAuthSignIn as OAuth } from "./types.js";

export interface SignInStatus {
  status: "waiting" | "done" | "failed";
  /** Why it failed, in words for the user. */
  error?: string;
  /** Who signed in, once done. */
  account?: string;
}

/** What a sign-in writes besides the vault. */
export interface SignInRecord {
  /** `key`: a further account's (accounts.ts); absent for the first. */
  setOAuthGrant(id: string, account: string | undefined, options: string[], key?: string): void;
  markInstalled(id: string, installed: boolean): boolean;
}

/** How long the user has to approve in the browser. */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const active = new Map<string, { status: SignInStatus; callback: LoopbackCallback<{ account?: string }> }>();

function page(title: string, text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:520px;margin:15vh auto;padding:0 20px;color:#1a1a2e">`
    + `<h2>${title}</h2><p>${text}</p></body></html>`;
}
const html = (status: number, title: string, text: string): CallbackResponse => ({ status, contentType: "text/html", body: page(title, text) });

/** The account's email from an ID token, else the name it signs in with (a
 *  Microsoft work account may have no email claim). It came straight from
 *  the token endpoint over TLS (OpenID Connect allows trusting it unverified
 *  then). */
function emailOf(idToken: unknown): string | undefined {
  if (typeof idToken !== "string") return undefined;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown; preferred_username?: unknown };
    const name = claims.email ?? claims.preferred_username;
    return typeof name === "string" && name ? name : undefined;
  } catch {
    return undefined; // no email shown, nothing else depends on it
  }
}

/** Who signed in, read from the API with the new token, for a service whose
 *  token answer carries no ID token (Spotify, X). Best effort: the sign-in
 *  stands without a name to show. */
async function accountFromApi(config: IntegrationConfig, auth: OAuth, accessToken: string): Promise<string | undefined> {
  if (!auth.account) return undefined;
  try {
    const path = auth.account.path;
    const res = await canonicalFetch(path.startsWith("https://") ? path : `${config.baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` }, timeoutMs: 10_000, approvedSecretValues: [accessToken],
    });
    let value: unknown = JSON.parse(await res.text());
    for (const key of auth.account.field.split(".")) value = (value as Record<string, unknown> | null)?.[key];
    return typeof value === "string" && value ? value : undefined;
  } catch {
    return undefined; // no name shown, nothing else depends on it
  }
}

/** A scope as services echo it back: Microsoft may answer
 *  "https://graph.microsoft.com/Mail.Read" for "Mail.Read", in any case. */
const scopeKey = (scope: string): string => {
  const named = scope.replace(/\/+$/, ""); // Google's mail scope is an address: "https://mail.google.com/"
  return named.slice(named.lastIndexOf("/") + 1).toLowerCase();
};

/** The scopes a token answer grants, as scopeKey spells them. An answer
 *  without `scope` grants what was asked for. Microsoft documents its list
 *  percent-encoded ("https%3A%2F%2Fgraph.microsoft.com%2Fmail.read"). */
function grantedScopes(answered: unknown, asked: string[]): Set<string> {
  const scopes = typeof answered === "string" ? answered.replace(/%(?:20|2f|3a)/gi, decodeURIComponent).split(" ") : asked;
  return new Set(scopes.map(scopeKey));
}

/** Scopes about who signs in and for how long, not access to anything: a
 *  service may leave them out of its answer or rename them (Google's `email`
 *  comes back as `userinfo.email`). */
const IDENTITY_SCOPES = new Set(["openid", "email", "profile", "offline_access"]);

/** Services whose answer to the code is not documented to list what was
 *  granted, so nothing is read into a scope missing from it. X also renamed
 *  one: `media.write` is now an alias of `media`. */
const UNLISTED_GRANTS = new Set(["ebay", "twitter"]);

/** Whether the answer lists what was granted and leaves out access the
 *  sign-in always asks for: the user unticked it at the consent screen.
 *  Microsoft's `X.ReadWrite` includes `X.Read`. */
function lacksOwnScope(config: IntegrationConfig, auth: OAuth, answered: unknown): boolean {
  if (UNLISTED_GRANTS.has(config.id)) return false;
  const granted = grantedScopes(answered, auth.scopes);
  return auth.scopes.filter((s) => !IDENTITY_SCOPES.has(s)).map(scopeKey)
    .some((key) => !granted.has(key) && !granted.has(key.replace(/\.read$/, ".readwrite")));
}

/** The options the user picked for this sign-in whose scopes the service
 *  granted. Google and Facebook also list what an earlier sign-in was granted:
 *  access not picked this time stays off. */
function grantedOptions(auth: OAuth, picked: readonly string[], answered: unknown, asked: string[]): string[] {
  const granted = grantedScopes(answered, asked);
  return (auth.options ?? []).filter((o) => picked.includes(o.id) && o.scopes.every((s) => granted.has(scopeKey(s)))).map((o) => o.id);
}

/** A failed sign-in in words for the user. A declined consent comes back as
 *  `access_denied`; at work or school that is often an admin's to grant. */
function failureText(config: IntegrationConfig, error: Error): string {
  if (/error: access_denied\b/.test(error.message)) {
    return `${config.name} didn't grant access: it was declined at the consent screen. On a work or school account, an admin may have to approve Local Agent X first.`;
  }
  return error.message;
}

/** The authorize URL for `scopes`, through the app in `clientId`; `challenge`
 *  is null for a service that takes no PKCE. */
function authorizeUrl(auth: OAuth, clientId: string, redirectUri: string, scopes: string[], state: string, challenge: string | null): string {
  const url = new URL(auth.authorizeUrl);
  const params: Record<string, string> = {
    client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: scopes.join(" "), state,
    ...(challenge ? { code_challenge: challenge, code_challenge_method: "S256" } : {}), ...auth.authorizeParams,
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/** One sign-in's code trade, once the browser comes back. */
interface Trade {
  config: IntegrationConfig;
  auth: OAuth;
  client: OAuthClient;
  /** The PKCE verifier, or null for a service that takes none. */
  verifier: string | null;
  scopes: string[];
  /** The optional access the user picked for this sign-in. */
  optionIds: readonly string[];
  vault: AppTokenVault;
  record: SignInRecord;
}

/** Trade the code for tokens, keep what makes the sign-in last, and record
 *  who signed in. Throws, in words for the user, when the service refuses or
 *  grants less than the sign-in needs; nothing is kept then. */
async function tradeCode(trade: Trade, code: string, redirectUri: string): Promise<{ account?: string }> {
  const { config, auth, client, vault } = trade;
  const app = clientAuth(auth, client);
  const got = await postTokenForm(auth.tokenUrl, {
    grant_type: "authorization_code", code, redirect_uri: redirectUri, ...(trade.verifier ? { code_verifier: trade.verifier } : {}), ...app.fields,
  }, { approved: app.approved, ...(app.basic ? { basic: app.basic } : {}), ...(auth.tokenMethod ? { method: auth.tokenMethod } : {}) });
  if (!got.ok) throw new Error(`${config.name} refused the sign-in (${got.said || got.error || `HTTP ${got.status}`}).`);
  let account: string | undefined;
  let key = "";
  let granted: unknown = got.answer.scope;
  if (auth.lasting) {
    const kept = await keepMetaSignIn(config, auth, client, got.accessToken, got.answer.permissions);
    vault.set(auth.refreshToken, kept.lasting, config.name);
    keepAppToken(auth.accessToken, kept.accessToken, kept.freshForMs, config.name, vault);
    if (kept.granted) granted = kept.granted.join(" ");
    account = kept.account ?? await accountFromApi(config, auth, kept.accessToken);
  } else {
    if (lacksOwnScope(config, auth, got.answer.scope)) {
      throw new Error(`${config.name} didn't give Local Agent X all the access it needs: some of it was left unticked at the consent screen. Sign in again and leave every box ticked.`);
    }
    const refresh = got.answer.refresh_token;
    if (typeof refresh !== "string" || !refresh) {
      throw new Error(`${config.name} didn't give LAX a lasting sign-in. Remove Local Agent X from your account's connected apps, then sign in again.`);
    }
    // Who it is decides whose tokens these replace, or that they are a further account's.
    account = emailOf(got.answer.id_token) ?? await accountFromApi(config, auth, got.accessToken);
    key = accountKeyFor(config, account, (name) => Boolean(vault.get(name)));
    const own = accountAuth(auth, key);
    vault.set(own.refreshToken, refresh, config.name);
    // Made through the app the sign-in started with, which may have been changed in Secrets since.
    keepAppToken(own.accessToken, got.accessToken, lifetimeMs(got.answer), config.name, vault, signInDigest(own, refresh, client));
  }
  const options = grantedOptions(auth, trade.optionIds, granted, trade.scopes);
  trade.record.setOAuthGrant(config.id, account, options, ...(key ? [key] : []));
  if (auth.mail) syncSignInMailbox(accountAuth(auth, key).accessToken, account && options.includes(auth.mail.option) ? { address: account, ...auth.mail } : null);
  trade.record.markInstalled(config.id, true);
  return { account };
}

/**
 * Start signing in to a built-in sign-in integration, with the optional
 * access the user picked (`optionIds`). Returns the URL to open in the
 * user's browser (with what to do if the service blocks the user's own app),
 * or why it cannot start. A sign-in already waiting for this
 * integration is abandoned.
 */
export async function startSignIn(
  config: IntegrationConfig,
  optionIds: readonly string[],
  vault: AppTokenVault,
  record: SignInRecord,
): Promise<{ authUrl: string; note?: string } | { error: string }> {
  const auth = config.builtin && config.auth?.type === "oauth" ? config.auth : null;
  if (!auth) return { error: `${config.name} has no sign-in.` };
  const options = auth.options ?? [];
  const unknown = optionIds.filter((id) => !options.some((o) => o.id === id));
  if (unknown.length > 0) return { error: `${config.name} has no access option ${unknown.join(", ")}.` };
  const client = oauthClientFor(auth, vault);
  if (!client) {
    return { error: auth.client ? `LAX's own ${config.name} app isn't set up yet. Use your own app for now.`
      : `${config.name} signs in through your own ${config.name} app: paste its client ID under Use your own ${config.name} app.` };
  }
  const scopes = [...auth.scopes, ...options.filter((o) => optionIds.includes(o.id)).flatMap((o) => o.scopes)];

  // A relayed sign-in's redirect is the relay, or the ID the service knows it by.
  const redirectName = auth.relay?.redirectName;
  const relayed = auth.relay ? (redirectName ? vault.get(redirectName) : SIGN_IN_RELAY) : undefined;
  if (redirectName && !relayed) {
    const label = config.credentials.find((c) => c.name === redirectName)?.description ?? redirectName;
    return { error: `Save your ${label} in ${config.name}'s setup first: signing in needs it.` };
  }

  active.get(config.id)?.callback.close();
  const pkce = auth.pkce === false ? null : generatePkce();
  const trade: Trade = { config, auth, client, verifier: pkce?.verifier ?? null, scopes, optionIds, vault, record };
  const nonce = randomBytes(16).toString("hex");
  const redirect: NonNullable<OAuth["redirect"]> = auth.relay ? { path: RELAY_CALLBACK_PATH } : auth.redirect ?? {};
  // What the service was told to redirect to: the exchange must name it again.
  let sentRedirect = "";
  const callback = startLoopbackCallback<{ account?: string }>({
    host: "127.0.0.1", port: redirect.port ?? 0, path: redirect.path ?? "/", onInvalid: "reject",
    state: auth.relay ? (port) => relayState(port, nonce) : nonce,
    ...(redirect.host ? { redirectHost: redirect.host } : {}),
    // A service that matches the registered port too gets that port or nothing.
    portFallback: redirect.port === undefined,
    label: `${config.name} sign-in`, timeoutMs: SIGN_IN_TIMEOUT_MS,
    successPage: page(`Signed in to ${config.name}`, "You can close this tab and go back to Local Agent X."),
    invalidResponse: () => html(400, "The sign-in didn't finish", "Go back to Local Agent X and try again."),
    exchangeFailedResponse: () => html(502, "The sign-in didn't finish", "Local Agent X couldn't complete it. Go back to Local Agent X to see why."),
    exchange: (code) => tradeCode(trade, code, sentRedirect),
  });
  let loopback: string;
  try {
    loopback = await callback.redirectUri;
  } catch (error) {
    return { error: `Couldn't start the sign-in: ${(error as Error).message}` };
  }
  sentRedirect = relayed ?? loopback;
  const state = auth.relay ? relayState(Number(new URL(loopback).port), nonce) : nonce;
  const entry = { status: { status: "waiting" } as SignInStatus, callback };
  active.set(config.id, entry);
  callback.result.then(
    ({ account }) => { entry.status = { status: "done", ...(account ? { account } : {}) }; },
    (error: Error) => { entry.status = { status: "failed", error: failureText(config, error) }; },
  );
  return {
    authUrl: authorizeUrl(auth, client.clientId, sentRedirect, scopes, state, pkce?.challenge ?? null),
    ...(client.own && auth.ownAppHelp ? { note: auth.ownAppHelp } : {}),
  };
}

/** Where the latest sign-in to an integration stands; null when none ran. */
export function signInStatus(id: string): SignInStatus | null {
  return active.get(id)?.status ?? null;
}

/** Ask the service to drop LAX's access (Disconnect). Best effort: the
 *  tokens are forgotten either way, whatever the service answers. An app with
 *  no secret names itself on the request (RFC 7009; X refuses it otherwise),
 *  and eBay's in a Basic header. */
export async function revokeSignIn(config: IntegrationConfig, vault: AppTokenVault): Promise<void> {
  const auth = config.builtin && config.auth?.type === "oauth" ? config.auth : null;
  const token = auth ? vault.get(auth.refreshToken) : undefined;
  if (!auth || !token) return;
  if (auth.lasting === "facebook-page") { await revokeFacebook(config, token); return; }
  if (!auth.revokeUrl) return;
  const client = oauthClientFor(auth, vault);
  const named = client && (!auth.clientSecret || auth.sendCredentials === "basic") ? clientAuth(auth, client) : null;
  await postTokenForm(auth.revokeUrl, { token, ...(named ? { token_type_hint: "refresh_token", ...named.fields } : {}) },
    { approved: [token, ...(named?.approved ?? [])], ...(named?.basic ? { basic: named.basic } : {}) });
}

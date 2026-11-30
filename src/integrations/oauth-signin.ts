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
 * Built-ins only, and only the addresses a declaration ships: the exchange
 * sends a client secret to `tokenUrl`.
 */
import { randomBytes } from "node:crypto";
import { generatePkce } from "../auth/pkce.js";
import { startLoopbackCallback, type CallbackResponse, type LoopbackCallback } from "../auth/loopback-callback.js";
import { canonicalFetch } from "../tools/web-egress.js";
import { keepAppToken, type AppTokenVault } from "./app-tokens.js";
import { clientFields, oauthClientFor } from "./oauth-clients.js";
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
  setOAuthGrant(id: string, account: string | undefined, options: string[]): void;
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
    const res = await canonicalFetch(`${config.baseUrl}${auth.account.path}`, {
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
const scopeKey = (scope: string): string => scope.slice(scope.lastIndexOf("/") + 1).toLowerCase();

/** The options whose scopes the service granted. An answer without `scope`
 *  grants what was asked for. */
function grantedOptions(auth: OAuth, answered: unknown, asked: string[]): string[] {
  const granted = new Set((typeof answered === "string" ? answered.split(" ") : asked).map(scopeKey));
  return (auth.options ?? []).filter((o) => o.scopes.every((s) => granted.has(scopeKey(s)))).map((o) => o.id);
}

/** A failed sign-in in words for the user. A declined consent comes back as
 *  `access_denied`; at work or school that is often an admin's to grant. */
function failureText(config: IntegrationConfig, error: Error): string {
  if (/error: access_denied\b/.test(error.message)) {
    return `${config.name} didn't grant access: it was declined at the consent screen. On a work or school account, an admin may have to approve Local Agent X first.`;
  }
  return error.message;
}

/** The authorize URL for `scopes`, through the app in `clientId`. */
function authorizeUrl(auth: OAuth, clientId: string, redirectUri: string, scopes: string[], state: string, challenge: string): string {
  const url = new URL(auth.authorizeUrl);
  const params: Record<string, string> = {
    client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: scopes.join(" "),
    state, code_challenge: challenge, code_challenge_method: "S256", ...auth.authorizeParams,
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/**
 * Start signing in to a built-in sign-in integration, with the optional
 * access the user picked (`optionIds`). Returns the URL to open in the
 * user's browser, or why it cannot start. A sign-in already waiting for this
 * integration is abandoned.
 */
export async function startSignIn(
  config: IntegrationConfig,
  optionIds: readonly string[],
  vault: AppTokenVault,
  record: SignInRecord,
): Promise<{ authUrl: string } | { error: string }> {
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

  active.get(config.id)?.callback.close();
  const { verifier, challenge } = generatePkce();
  const state = randomBytes(16).toString("hex");
  const redirect = auth.redirect ?? {};
  const callback = startLoopbackCallback<{ account?: string }>({
    host: "127.0.0.1", port: redirect.port ?? 0, path: redirect.path ?? "/", state, onInvalid: "reject",
    ...(redirect.host ? { redirectHost: redirect.host } : {}),
    // A service that matches the registered port too gets that port or nothing.
    portFallback: redirect.port === undefined,
    label: `${config.name} sign-in`, timeoutMs: SIGN_IN_TIMEOUT_MS,
    successPage: page(`Signed in to ${config.name}`, "You can close this tab and go back to Local Agent X."),
    invalidResponse: () => html(400, "The sign-in didn't finish", "Go back to Local Agent X and try again."),
    exchangeFailedResponse: () => html(502, "The sign-in didn't finish", "Local Agent X couldn't complete it. Go back to Local Agent X to see why."),
    exchange: async (code, redirectUri) => {
      const got = await postTokenForm(auth.tokenUrl, {
        grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, ...clientFields(client),
      }, client.clientSecret ? { approved: [client.clientSecret] } : {});
      if (!got.ok) throw new Error(`${config.name} refused the sign-in (${got.said || got.error || `HTTP ${got.status}`}).`);
      const refresh = got.answer.refresh_token;
      if (typeof refresh !== "string" || !refresh) {
        throw new Error(`${config.name} didn't give LAX a lasting sign-in. Remove Local Agent X from your account's connected apps, then sign in again.`);
      }
      vault.set(auth.refreshToken, refresh, config.name);
      keepAppToken(auth.accessToken, got.accessToken, lifetimeMs(got.answer), config.name, vault);
      const account = emailOf(got.answer.id_token) ?? await accountFromApi(config, auth, got.accessToken);
      record.setOAuthGrant(config.id, account, grantedOptions(auth, got.answer.scope, scopes));
      record.markInstalled(config.id, true);
      return { account };
    },
  });
  let redirectUri: string;
  try {
    redirectUri = await callback.redirectUri;
  } catch (error) {
    return { error: `Couldn't start the sign-in: ${(error as Error).message}` };
  }
  const entry = { status: { status: "waiting" } as SignInStatus, callback };
  active.set(config.id, entry);
  callback.result.then(
    ({ account }) => { entry.status = { status: "done", ...(account ? { account } : {}) }; },
    (error: Error) => { entry.status = { status: "failed", error: failureText(config, error) }; },
  );
  return { authUrl: authorizeUrl(auth, client.clientId, redirectUri, scopes, state, challenge) };
}

/** Where the latest sign-in to an integration stands; null when none ran. */
export function signInStatus(id: string): SignInStatus | null {
  return active.get(id)?.status ?? null;
}

/** Ask the service to drop LAX's access (Disconnect). Best effort: the
 *  tokens are forgotten either way. An app with no secret names itself on
 *  the request (RFC 7009; X refuses it otherwise). */
export async function revokeSignIn(config: IntegrationConfig, vault: AppTokenVault): Promise<void> {
  const auth = config.builtin && config.auth?.type === "oauth" ? config.auth : null;
  const token = auth ? vault.get(auth.refreshToken) : undefined;
  if (!auth?.revokeUrl || !token) return;
  const client = auth.clientSecret ? null : oauthClientFor(auth, vault);
  try {
    await canonicalFetch(auth.revokeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, ...(client ? { token_type_hint: "refresh_token", client_id: client.clientId } : {}) }).toString(),
      timeoutMs: 10_000,
      approvedSecretValues: [token],
    });
  } catch {
    /* the service keeps a grant it can no longer use: LAX forgets the token */
  }
}

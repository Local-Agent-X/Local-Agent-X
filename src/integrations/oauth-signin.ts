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
import { oauthClientFor } from "./oauth-clients.js";
import { lifetimeMs, postTokenForm } from "./token-request.js";
import type { IntegrationAuth, IntegrationConfig } from "./types.js";

type OAuth = Extract<IntegrationAuth, { type: "oauth" }>;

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

/** The account's email from an ID token. It came straight from the token
 *  endpoint over TLS (OpenID Connect allows trusting it unverified then). */
function emailOf(idToken: unknown): string | undefined {
  if (typeof idToken !== "string") return undefined;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: unknown };
    return typeof claims.email === "string" ? claims.email : undefined;
  } catch {
    return undefined; // no email shown, nothing else depends on it
  }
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
  if (!client) return { error: `LAX's own ${config.name} app isn't set up yet. Use your own app for now.` };
  const scopes = [...auth.scopes, ...options.filter((o) => optionIds.includes(o.id)).flatMap((o) => o.scopes)];

  active.get(config.id)?.callback.close();
  const { verifier, challenge } = generatePkce();
  const state = randomBytes(16).toString("hex");
  const callback = startLoopbackCallback<{ account?: string }>({
    host: "127.0.0.1", port: 0, path: "/", state, portFallback: true, onInvalid: "reject",
    label: `${config.name} sign-in`, timeoutMs: SIGN_IN_TIMEOUT_MS,
    successPage: page(`Signed in to ${config.name}`, "You can close this tab and go back to Local Agent X."),
    invalidResponse: () => html(400, "The sign-in didn't finish", "Go back to Local Agent X and try again."),
    exchangeFailedResponse: () => html(502, "The sign-in didn't finish", "Local Agent X couldn't complete it. Go back to Local Agent X to see why."),
    exchange: async (code, redirectUri) => {
      const got = await postTokenForm(auth.tokenUrl, {
        grant_type: "authorization_code", code, redirect_uri: redirectUri,
        client_id: client.clientId, client_secret: client.clientSecret, code_verifier: verifier,
      }, { approved: [client.clientSecret] });
      if (!got.ok) throw new Error(`${config.name} refused the sign-in (${got.said || got.error || `HTTP ${got.status}`}).`);
      const refresh = got.answer.refresh_token;
      if (typeof refresh !== "string" || !refresh) {
        throw new Error(`${config.name} didn't give LAX a lasting sign-in. Remove Local Agent X from your account's connected apps, then sign in again.`);
      }
      vault.set(auth.refreshToken, refresh, config.name);
      keepAppToken(auth.accessToken, got.accessToken, lifetimeMs(got.answer), config.name, vault);
      const granted = typeof got.answer.scope === "string" ? got.answer.scope.split(" ") : scopes;
      const account = emailOf(got.answer.id_token);
      record.setOAuthGrant(config.id, account, options.filter((o) => o.scopes.every((s) => granted.includes(s))).map((o) => o.id));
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
    (error: Error) => { entry.status = { status: "failed", error: error.message }; },
  );
  return { authUrl: authorizeUrl(auth, client.clientId, redirectUri, scopes, state, challenge) };
}

/** Where the latest sign-in to an integration stands; null when none ran. */
export function signInStatus(id: string): SignInStatus | null {
  return active.get(id)?.status ?? null;
}

/** Ask the service to drop LAX's access (Disconnect). Best effort: the
 *  tokens are forgotten either way. */
export async function revokeSignIn(config: IntegrationConfig, vault: AppTokenVault): Promise<void> {
  const auth = config.builtin && config.auth?.type === "oauth" ? config.auth : null;
  const token = auth ? vault.get(auth.refreshToken) : undefined;
  if (!auth?.revokeUrl || !token) return;
  try {
    await canonicalFetch(auth.revokeUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
      timeoutMs: 10_000,
      approvedSecretValues: [token],
    });
  } catch {
    /* the service keeps a grant it can no longer use: LAX forgets the token */
  }
}

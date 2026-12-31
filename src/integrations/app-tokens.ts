/**
 * Values LAX keeps in the vault for an integration so the agent can name one
 * {{NAME}} and send it as is:
 *  - an app token from a client ID and secret (the OAuth client-credentials
 *    grant). Spotify's last an hour, eBay's two and Shopify's a day, so a
 *    token the user pasted stopped working the same afternoon;
 *  - an HTTP Basic pair, base64(username:password), which a {{NAME}}
 *    placeholder cannot compute (Jira, Twilio);
 *  - a signed-in user's access token, renewed from the refresh token their
 *    sign-in left (Google; oauth-signin.ts) or, for Meta, from what
 *    meta-sign-in.ts keeps instead, and before a sign-in, what the
 *    integration sends without one (Spotify's app token, X's pasted token).
 * http_request asks for them to be freshened before it resolves them.
 *
 * Built-ins only: the exchange sends the client secret to the declaration's
 * `tokenUrl`, so only an address shipped in this repo (with a site value its
 * declared pattern accepts) may receive it. A custom integration's author
 * could otherwise name any stored secret and any host.
 */
import { createHash } from "node:crypto";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { accountAuth, isAccountKey } from "./accounts.js";
import { siteUrl } from "./site.js";
import { renewMetaSignIn } from "./meta-sign-in.js";
import { clientAuth, oauthClientFor, type OAuthClient } from "./oauth-clients.js";
import { lifetimeMs, postTokenForm } from "./token-request.js";
import type { IntegrationAuth, IntegrationConfig, IntegrationDeclaration } from "./types.js";

type ClientCredentials = Extract<IntegrationAuth, { type: "client_credentials" }>;
type Basic = Extract<IntegrationAuth, { type: "basic" }>;
type OAuth = Extract<IntegrationAuth, { type: "oauth" }>;

/** The vault as the exchange uses it. */
export interface AppTokenVault {
  get(name: string): string | undefined;
  set(name: string, value: string, service?: string): void;
}

type Owner = { declaration: IntegrationDeclaration; auth: ClientCredentials | Basic | OAuth };

/** Each kept value's name, with the built-in that owns it. */
const OWNERS = new Map<string, Owner>(
  BUILTIN_INTEGRATIONS.flatMap((d): Array<[string, Owner]> => {
    if (d.auth?.type === "client_credentials") return [[d.auth.accessToken, { declaration: d, auth: d.auth }]];
    if (d.auth?.type === "basic") return [[d.auth.encoded, { declaration: d, auth: d.auth }]];
    if (d.auth?.type === "oauth") return [[d.auth.accessToken, { declaration: d, auth: d.auth }]];
    return [];
  }),
);

/** The built-in a kept value belongs to: by its declared name, or, for a
 *  further account of a service that takes several, by that name with the
 *  account's key after it, once that account is signed in. */
function ownerOf(name: string, vault: AppTokenVault): Owner | undefined {
  const declared = OWNERS.get(name);
  if (declared) return declared;
  for (const { declaration, auth } of OWNERS.values()) {
    if (auth.type !== "oauth" || !auth.manyAccounts || !name.startsWith(`${auth.accessToken}_`)) continue;
    const key = name.slice(auth.accessToken.length + 1);
    if (!isAccountKey(key)) continue;
    const own = accountAuth(auth, key);
    if (vault.get(own.refreshToken)) return { declaration, auth: own };
  }
  return undefined;
}

/** Renewed this long before the service says the token expires. */
const MARGIN_MS = 60_000;
/** When each token, by name, stops counting as fresh, and the digest of the
 *  credentials it was made from, the only ones it is fresh for. Unknown (a
 *  restart) counts as stale: one exchange, rather than a call failing on an
 *  old token. */
const freshness = new Map<string, { until: number; madeFrom: string }>();
const inFlight = new Map<string, { madeFrom: string; done: Promise<string | null> }>();

/** Credentials as they are remembered: in memory only, and never themselves. */
function credentialsDigest(credentials: ReadonlyArray<string | undefined>): string {
  return createHash("sha256").update(JSON.stringify(credentials)).digest("hex");
}

/** The digest of what a sign-in's access token is made from: its refresh token
 *  and the app it went through. Meta renews a sign-in with its own token, not
 *  through the app, so there the app counts for nothing. */
export function signInDigest(auth: OAuth, refreshToken: string, client: OAuthClient | null): string {
  return credentialsDigest(auth.lasting ? [refreshToken] : [refreshToken, client?.clientId, client?.clientSecret]);
}

/** The digest of what an exchange started now would send. Each exchange below
 *  keeps its token under the same values in the same order. */
function digestInVault(auth: ClientCredentials | OAuth, vault: AppTokenVault): string {
  if (auth.type === "client_credentials") return credentialsDigest([vault.get(auth.clientId), vault.get(auth.clientSecret)]);
  const refreshToken = vault.get(auth.refreshToken);
  if (refreshToken) return signInDigest(auth, refreshToken, auth.lasting ? null : oauthClientFor(auth, vault));
  const fallback = auth.withoutSignIn;
  if (fallback?.type === "client_credentials") return credentialsDigest([vault.get(auth.clientId), vault.get(fallback.clientSecret)]);
  return credentialsDigest(fallback ? [vault.get(fallback.token)] : []);
}

/** The integration as the server holds it, with the user's site value. Loaded
 *  here, not at the top: the registry imports this subsystem's other modules,
 *  and only a site integration needs it. */
async function liveConfig(id: string): Promise<IntegrationConfig | undefined> {
  const { activeIntegrationRegistry } = await import("./registry.js");
  return activeIntegrationRegistry()?.get(id);
}

/** Store base64(username:password) when it differs from what is kept. The
 *  username may be the integration's site value (Twilio's Account SID, which
 *  its URLs carry), not a vault entry. */
async function encodeBasic(declaration: IntegrationDeclaration, auth: Basic, vault: AppTokenVault): Promise<string | null> {
  const service = declaration.name;
  const username = declaration.site?.name === auth.username ? (await liveConfig(declaration.id))?.siteValue : vault.get(auth.username);
  const password = vault.get(auth.password);
  if (!username || !password) return `${service} needs both of its sign-in values saved first.`;
  const encoded = Buffer.from(`${username}:${password}`).toString("base64");
  if (vault.get(auth.encoded) !== encoded) vault.set(auth.encoded, encoded, service);
  return null;
}

/** The token server's address, with the user's site in it when it has one. */
async function tokenUrlOf(declaration: IntegrationDeclaration, auth: ClientCredentials): Promise<string | null> {
  if (!declaration.site) return auth.tokenUrl;
  const config = await liveConfig(declaration.id);
  return config ? siteUrl(config, auth.tokenUrl) : null;
}

/** Store a token LAX keeps, fresh for `lifetime` ms less a margin while the
 *  credentials it was made from (`madeFrom`, their digest) are the ones in the
 *  vault. Without `madeFrom` it counts as made from what the vault holds now:
 *  leave it out only when nothing it was made from can have changed since. */
export function keepAppToken(name: string, value: string, lifetime: number, service: string, vault: AppTokenVault, madeFrom?: string): void {
  vault.set(name, value, service);
  const auth = ownerOf(name, vault)?.auth;
  const digest = madeFrom ?? (auth && auth.type !== "basic" ? digestInVault(auth, vault) : "");
  freshness.set(name, { until: Date.now() + lifetime - MARGIN_MS, madeFrom: digest });
}

/**
 * Exchange the client ID and secret for a new token and store it. Null on
 * success, else why it failed, in words for the user. Reached only through
 * freshenAppTokens, which finds `auth` among the built-ins.
 */
async function refreshAppToken(declaration: IntegrationDeclaration, auth: ClientCredentials, vault: AppTokenVault): Promise<string | null> {
  const service = declaration.name;
  const clientId = vault.get(auth.clientId);
  const clientSecret = vault.get(auth.clientSecret);
  if (!clientId || !clientSecret) return `${service} needs its client ID and client secret saved first.`;
  const tokenUrl = await tokenUrlOf(declaration, auth);
  if (!tokenUrl) return `${service} needs its address saved first: set it up again in Settings.`;
  // Shopify takes the ID and secret in the form; the others in a Basic header.
  const inBody = auth.sendCredentials === "body";
  const got = await postTokenForm(tokenUrl, {
    grant_type: "client_credentials",
    ...(inBody ? { client_id: clientId, client_secret: clientSecret } : {}),
    ...(auth.scope ? { scope: auth.scope } : {}),
  }, inBody ? { approved: [clientId, clientSecret] } : { basic: { clientId, clientSecret } });
  if (!got.ok) {
    if (got.error === "unreachable") return `Couldn't get a ${service} token: ${got.said}`;
    return `${service} refused the client ID and secret (HTTP ${got.status}${got.said ? `: ${got.said}` : ""}).`;
  }
  keepAppToken(auth.accessToken, got.accessToken, lifetimeMs(got.answer), service, vault, credentialsDigest([clientId, clientSecret]));
  return null;
}

/**
 * The token a sign-in integration sends before anyone signs in, kept under the
 * sign-in's own name: an app token from the app's ID and secret, or a copy of
 * the token the user pasted (copied on every call, so a token changed in
 * Secrets is the one sent). Null on success, else why not.
 */
async function tokenWithoutSignIn(declaration: IntegrationDeclaration, auth: OAuth, vault: AppTokenVault): Promise<string | null> {
  const service = declaration.name;
  const fallback = auth.withoutSignIn;
  if (!fallback) return `Not signed in to ${service}: sign in again in Settings.`;
  if (fallback.type === "client_credentials") {
    return refreshAppToken(declaration, {
      type: "client_credentials", tokenUrl: fallback.tokenUrl, clientId: auth.clientId, clientSecret: fallback.clientSecret, accessToken: auth.accessToken,
      ...(fallback.scope ? { scope: fallback.scope } : {}),
    }, vault);
  }
  const pasted = vault.get(fallback.token);
  if (!pasted) return `${service} needs you to sign in, or to save ${fallback.token} for what works without signing in.`;
  if (vault.get(auth.accessToken) !== pasted) vault.set(auth.accessToken, pasted, service);
  return null;
}

/**
 * Renew a signed-in user's access token from the refresh token the sign-in
 * kept, through the same app the user signed in with. Null on success, else
 * why not; a revoked or expired sign-in says to sign in again. Not signed in,
 * it falls back to what the integration sends without a sign-in.
 */
async function refreshSignInToken(declaration: IntegrationDeclaration, auth: OAuth, vault: AppTokenVault): Promise<string | null> {
  const service = declaration.name;
  const refreshToken = vault.get(auth.refreshToken);
  if (!refreshToken) return tokenWithoutSignIn(declaration, auth, vault);
  if (auth.lasting) {
    const kept = await renewMetaSignIn(auth, refreshToken, vault.get(auth.accessToken));
    if ("signedOut" in kept) return `${service} signed LAX out (${kept.signedOut}). Sign in again in Settings.`;
    if (kept.lasting !== refreshToken) vault.set(auth.refreshToken, kept.lasting, service);
    keepAppToken(auth.accessToken, kept.accessToken, kept.freshForMs, service, vault, signInDigest(auth, kept.lasting, null));
    return null;
  }
  const client = oauthClientFor(auth, vault);
  if (!client) return `The app ${service} was signed in through is no longer set up: sign in again in Settings.`;
  const app = clientAuth(auth, client);
  const got = await postTokenForm(auth.tokenUrl, {
    grant_type: "refresh_token", refresh_token: refreshToken, ...app.fields,
  }, { approved: [refreshToken, ...app.approved], ...(app.basic ? { basic: app.basic } : {}) });
  if (!got.ok) {
    if (got.error === "invalid_grant") return `${service} signed LAX out (the sign-in expired or was revoked). Sign in again in Settings.`;
    if (got.error === "unreachable") return `Couldn't renew the ${service} sign-in: ${got.said}`;
    return `${service} refused to renew the sign-in (HTTP ${got.status}${got.said ? `: ${got.said}` : ""}).`;
  }
  // Microsoft, Spotify and X hand back a new refresh token each time and
  // retire the old one: keeping the old one signs the user out next time.
  const handed = got.answer.refresh_token;
  const next = typeof handed === "string" && handed ? handed : refreshToken;
  if (next !== refreshToken) vault.set(auth.refreshToken, next, service);
  keepAppToken(auth.accessToken, got.accessToken, lifetimeMs(got.answer), service, vault, signInDigest(auth, next, client));
  return null;
}

/** Renew one token unless it is still fresh for the credentials the vault
 *  holds. Null when it is ready, else why not. */
async function freshenToken(name: string, declaration: IntegrationDeclaration, auth: ClientCredentials | OAuth, vault: AppTokenVault): Promise<string | null> {
  for (;;) {
    const madeFrom = digestInVault(auth, vault);
    const kept = freshness.get(name);
    // A token the vault no longer holds (deleted in Secrets) is never fresh.
    if (kept && kept.until > Date.now() && kept.madeFrom === madeFrom && vault.get(name)) return null;
    const running = inFlight.get(name);
    if (running?.madeFrom === madeFrom) return running.done;
    if (running) {
      // It is trading credentials changed since: its answer says nothing about these.
      await running.done;
      continue;
    }
    const done = (auth.type === "oauth" ? refreshSignInToken(declaration, auth, vault) : refreshAppToken(declaration, auth, vault))
      .finally(() => inFlight.delete(name));
    inFlight.set(name, { madeFrom, done });
    return done;
  }
}

/**
 * Bring the kept values among `names` up to date: renew a token that is stale
 * or was made from credentials the vault no longer holds, re-encode a Basic
 * pair. Returns why each one that could not be made ready failed; a name that
 * is not a kept value is left alone. Two calls at once share one exchange.
 */
export async function freshenAppTokens(names: readonly string[], vault: AppTokenVault): Promise<string[]> {
  const failures: string[] = [];
  for (const name of new Set(names)) {
    const owner = ownerOf(name, vault);
    if (!owner) continue;
    if (owner.auth.type === "basic") {
      const failed = await encodeBasic(owner.declaration, owner.auth, vault);
      if (failed) failures.push(failed);
      continue;
    }
    const failed = await freshenToken(name, owner.declaration, owner.auth, vault);
    if (failed) failures.push(failed);
  }
  return failures;
}

/**
 * The current access token of the account whose token is kept as `name`, to log
 * in to `host` with instead of a password. Throws, in words for the user, when
 * the account is signed out or `host` is not one its service declares: the
 * token opens the whole mailbox, so a changed host must never receive it.
 */
export async function mailLoginToken(name: string, host: string, vault: AppTokenVault): Promise<string> {
  const owner = ownerOf(name, vault);
  if (owner?.auth.type !== "oauth" || !vault.get(owner.auth.refreshToken)) throw new Error("This mailbox's sign-in is gone: sign in to its account again in Settings → Tools & Integrations.");
  const { mail } = owner.auth;
  if (!mail || ![mail.smtp.host, mail.imap.host].includes(host)) throw new Error(`${owner.declaration.name}'s sign-in is not for ${host}, so nothing was sent.`);
  const [failed] = await freshenAppTokens([name], vault);
  const token = vault.get(name);
  if (failed || !token) throw new Error(failed ?? `Not signed in to ${owner.declaration.name}: sign in again in Settings.`);
  return token;
}

/** Drop what is known about a token's freshness (its integration was disconnected). */
export function forgetAppToken(name: string): void {
  freshness.delete(name);
}

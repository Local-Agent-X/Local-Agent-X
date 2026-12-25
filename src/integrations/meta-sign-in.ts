/**
 * Keeping a Meta sign-in, which comes with no refresh token (`lasting` in
 * types.ts). The callers store what this returns: oauth-signin.ts at sign-in,
 * app-tokens.ts when the agent's token is due.
 *
 * Instagram (the Instagram API with Instagram Login): the code buys a token
 * that lasts about an hour; LAX trades it for one that lasts 60 days
 * (ig_exchange_token) and renews that one with itself (ig_refresh_token),
 * which Instagram allows once it is a day old. Renewed daily while in use, a
 * sign-in lapses only after 60 days unused.
 *
 * Facebook: the code buys a user token that lasts hours; LAX trades it for one
 * that lasts about 60 days (fb_exchange_token), reads which permissions and
 * Pages the user granted, and keeps the first one's Page token, which a
 * long-lived user token makes never expire. The agent acts as that Page, so no
 * Page token ever passes through its results. Facebook still ends it after 90
 * days without the user's own activity, or on a password change: the agent's
 * calls then fail with Facebook's reason, and the user signs in again.
 */
import { canonicalFetch } from "../tools/web-egress.js";
import type { OAuthClient } from "./oauth-clients.js";
import { lifetimeMs, postTokenForm } from "./token-request.js";
import type { IntegrationConfig, OAuthSignIn } from "./types.js";

const DAY_MS = 24 * 60 * 60_000;
/** Where Instagram trades and renews its long-lived tokens. */
const INSTAGRAM_GRAPH = "https://graph.instagram.com";
/** A Page token does not expire; LAX looks again this often anyway. */
const PAGE_TOKEN_RECHECK_MS = 30 * DAY_MS;
/** Instagram renews a token only once it is a day old; one that was not
 *  renewed is used as it is and tried again this much later. */
const INSTAGRAM_RETRY_MS = 60 * 60_000;

/** What a Meta sign-in leaves for the vault: the value that keeps it
 *  (`refreshToken`), the token the agent sends (`accessToken`) and how long
 *  that counts as fresh. */
export interface KeptMetaSignIn {
  lasting: string;
  accessToken: string;
  freshForMs: number;
  account?: string;
  /** The permissions the user granted, at sign-in: Facebook is asked for them,
   *  as its answer to the code lists none; Instagram's answer to the code lists
   *  them. Left out when Instagram's didn't. */
  granted?: string[];
}

/** The permissions Instagram's answer to the code lists as granted: documented
 *  as one comma-separated string, read as an array too. Undefined when the
 *  answer has no such list. */
function instagramPermissions(answered: unknown): string[] | undefined {
  if (typeof answered === "string") return answered.split(/[\s,]+/).filter(Boolean);
  return Array.isArray(answered) ? answered.filter((p): p is string => typeof p === "string") : undefined;
}

/** Trade the short-lived token the code bought for what lasts. `codePermissions`
 *  is the code answer's `permissions`, which only Instagram sends. Throws,
 *  in words for the user, when the service refuses or the user declined access
 *  the sign-in always needs. */
export async function keepMetaSignIn(config: IntegrationConfig, auth: OAuthSignIn, client: OAuthClient, shortToken: string, codePermissions?: unknown): Promise<KeptMetaSignIn> {
  const secret = client.clientSecret ?? "";
  if (auth.lasting === "instagram") {
    const granted = instagramPermissions(codePermissions);
    if (granted && auth.scopes.some((scope) => !granted.includes(scope))) {
      throw new Error("Instagram didn't give Local Agent X all the access it needs: some of it was declined in Instagram's dialog. Sign in again and allow all of it.");
    }
    const got = await postTokenForm(`${INSTAGRAM_GRAPH}/access_token`, {
      grant_type: "ig_exchange_token", client_secret: secret, access_token: shortToken,
    }, { method: "GET", approved: [secret, shortToken] });
    if (!got.ok) throw new Error(`Instagram wouldn't make the sign-in last (${got.said || got.error || `HTTP ${got.status}`}).`);
    return { lasting: got.accessToken, accessToken: got.accessToken, freshForMs: Math.min(DAY_MS, lifetimeMs(got.answer)), ...(granted ? { granted } : {}) };
  }
  const got = await postTokenForm(auth.tokenUrl, {
    grant_type: "fb_exchange_token", client_id: client.clientId, client_secret: secret, fb_exchange_token: shortToken,
  }, { method: "GET", approved: [secret, shortToken] });
  if (!got.ok) throw new Error(`Facebook wouldn't make the sign-in last (${got.said || got.error || `HTTP ${got.status}`}).`);
  const permissions = await facebookPermissions(config, got.accessToken);
  if (auth.scopes.some((scope) => permissions.get(scope) === "declined")) {
    throw new Error("Facebook didn't give Local Agent X all the access it needs: some of it was declined in Facebook's dialog. Sign in again and allow all of it.");
  }
  const granted = [...permissions].filter(([, status]) => status === "granted").map(([permission]) => permission);
  const pages = await grantedPages(config, got.accessToken);
  const page = pages[0];
  if (!page) throw new Error("Facebook didn't grant LAX any Page. Sign in again and choose the Page your agent should manage.");
  const account = pages.length > 1 ? `${page.name} (the first of the ${pages.length} Pages you chose)` : page.name;
  return { lasting: got.accessToken, accessToken: page.token, freshForMs: PAGE_TOKEN_RECHECK_MS, account, granted };
}

/** Far more than the permissions one app asks for, so the list comes in one page. */
const PERMISSIONS_LIMIT = 100;

/** Each permission Facebook lists for the user token, with its status
 *  ("granted", "declined"). Throws when it can't be read: without it, access
 *  the user declined would pass for granted. */
async function facebookPermissions(config: IntegrationConfig, userToken: string): Promise<Map<string, string>> {
  let answer: { data?: unknown; error?: { message?: unknown } };
  try {
    const res = await canonicalFetch(`${config.baseUrl}/me/permissions?limit=${PERMISSIONS_LIMIT}`, {
      headers: { Authorization: `Bearer ${userToken}` }, timeoutMs: 10_000, approvedSecretValues: [userToken],
    });
    answer = JSON.parse(await res.text()) as typeof answer;
  } catch (error) {
    throw new Error(`Couldn't read what access you gave on Facebook (${(error as Error).message}). Sign in again.`);
  }
  if (!Array.isArray(answer.data)) {
    throw new Error(`Couldn't read what access you gave on Facebook${typeof answer.error?.message === "string" ? ` (${answer.error.message})` : ""}. Sign in again.`);
  }
  return new Map(answer.data.flatMap((p: { permission?: unknown; status?: unknown }): Array<[string, string]> =>
    typeof p.permission === "string" && typeof p.status === "string" ? [[p.permission, p.status]] : []));
}

/** The Pages the user granted, each with its Page token. */
async function grantedPages(config: IntegrationConfig, userToken: string): Promise<Array<{ name: string; token: string }>> {
  let answer: { data?: unknown; error?: { message?: unknown } };
  try {
    const res = await canonicalFetch(`${config.baseUrl}/me/accounts?fields=name,access_token`, {
      headers: { Authorization: `Bearer ${userToken}` }, timeoutMs: 10_000, approvedSecretValues: [userToken],
    });
    answer = JSON.parse(await res.text()) as typeof answer;
  } catch (error) {
    throw new Error(`Couldn't read your Facebook Pages: ${(error as Error).message}`);
  }
  if (!Array.isArray(answer.data)) {
    throw new Error(`Couldn't read your Facebook Pages${typeof answer.error?.message === "string" ? ` (${answer.error.message})` : ""}.`);
  }
  return answer.data.flatMap((p: { name?: unknown; access_token?: unknown }) =>
    typeof p.name === "string" && typeof p.access_token === "string" && p.access_token ? [{ name: p.name, token: p.access_token }] : []);
}

/** Bring a Meta sign-in's token up to date from what keeps it. `signedOut`
 *  when only signing in again can: Meta says the token is expired or
 *  revoked, or the Page token is gone from the vault. */
export async function renewMetaSignIn(auth: OAuthSignIn, lasting: string, current: string | undefined): Promise<KeptMetaSignIn | { signedOut: string }> {
  if (auth.lasting === "facebook-page") {
    return current ? { lasting, accessToken: current, freshForMs: PAGE_TOKEN_RECHECK_MS } : { signedOut: "the Page token was deleted" };
  }
  const got = await postTokenForm(`${INSTAGRAM_GRAPH}/refresh_access_token`, {
    grant_type: "ig_refresh_token", access_token: lasting,
  }, { method: "GET", approved: [lasting] });
  if (got.ok) return { lasting: got.accessToken, accessToken: got.accessToken, freshForMs: Math.min(DAY_MS, lifetimeMs(got.answer)) };
  if (got.error === "invalid_grant") return { signedOut: got.said || "the sign-in expired or was revoked" };
  // Too young to renew, or Instagram unreachable: the token still works.
  return { lasting, accessToken: lasting, freshForMs: INSTAGRAM_RETRY_MS };
}

/** Disconnect: Facebook drops the app's grant when the user token asks
 *  (DELETE /me/permissions). Best effort, like every revoke. */
export async function revokeFacebook(config: IntegrationConfig, userToken: string): Promise<void> {
  try {
    await canonicalFetch(`${config.baseUrl}/me/permissions`, {
      method: "DELETE", headers: { Authorization: `Bearer ${userToken}` }, timeoutMs: 10_000, approvedSecretValues: [userToken],
    });
  } catch {
    /* an expired user token cannot revoke: LAX forgets the tokens either way */
  }
}

/**
 * The accounts signed in to one sign-in integration, when it takes several
 * (`manyAccounts`: Google). The first account's tokens are under the names the
 * declaration ships, as they always were; each further one's are under the
 * same names with its key after them (GOOGLE_ACCESS_TOKEN_MYSHOP), so nothing
 * stored before has to move. Who an account is comes from the service at
 * sign-in: signing in again as one renews it, signing in as another adds it.
 */
import type { IntegrationConfig, OAuthSignIn } from "./types.js";

export interface SignInAccount {
  /** "" for the first account; else what follows its vault names. */
  key: string;
  /** Who signed in, when the service said. */
  account?: string;
  /** The optional access they granted. */
  options: string[];
  /** The declared sign-in, with this account's own vault names in it. */
  auth: OAuthSignIn;
}

const KEY = /^[A-Z0-9_]{1,24}$/;
export const isAccountKey = (value: unknown): value is string => typeof value === "string" && KEY.test(value);

const sameAccount = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The sign-in as the account `key` has it: its own token names. */
export function accountAuth(auth: OAuthSignIn, key: string): OAuthSignIn {
  return key ? { ...auth, refreshToken: `${auth.refreshToken}_${key}`, accessToken: `${auth.accessToken}_${key}` } : auth;
}

/** The accounts signed in now, the first one first. */
export function accountsOf(config: IntegrationConfig, has: (secretName: string) => boolean): SignInAccount[] {
  const auth = config.builtin && config.auth?.type === "oauth" ? config.auth : null;
  if (!auth) return [];
  return [{ key: "", account: config.oauthAccount, options: config.oauthOptions ?? [] }, ...(config.moreAccounts ?? [])]
    .map((entry) => ({ ...entry, auth: accountAuth(auth, entry.key) }))
    .filter((entry) => has(entry.auth.refreshToken));
}

/** The integration as one account has it: what renews, checks and describes
 *  a sign-in reads this and needs to know nothing about the others. */
export function asAccount(config: IntegrationConfig, account: SignInAccount): IntegrationConfig {
  return { ...config, auth: account.auth, oauthAccount: account.account, oauthOptions: account.options };
}

/** The key a new sign-in is kept under: the same account's own, the first
 *  place when it is free, else a new one from the address. */
export function accountKeyFor(config: IntegrationConfig, account: string | undefined, has: (secretName: string) => boolean): string {
  if (config.auth?.type !== "oauth" || !config.auth.manyAccounts || !account) return "";
  const signedIn = accountsOf(config, has);
  const same = signedIn.find((entry) => sameAccount(entry.account, account));
  if (same) return same.key;
  if (!signedIn.some((entry) => entry.key === "")) return "";
  const base = account.split("@")[0].toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 20) || "ACCOUNT";
  const taken = new Set(signedIn.map((entry) => entry.key));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
}

/** `more` with the account under `key` replaced; an older entry for the same
 *  account goes too, so one account is never listed twice. */
export function withAccount(more: IntegrationConfig["moreAccounts"], entry: { key: string; account?: string; options: string[] }): NonNullable<IntegrationConfig["moreAccounts"]> {
  const others = (more ?? []).filter((other) => other.key !== entry.key && !sameAccount(other.account, entry.account));
  return entry.key ? [...others, entry] : others;
}

/** The further accounts a saved settings file lists, as far as they are ones. */
export function savedAccounts(raw: unknown, declaredOptions: readonly string[]): NonNullable<IntegrationConfig["moreAccounts"]> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: { key?: unknown; account?: unknown; options?: unknown } | null) => (isAccountKey(entry?.key) ? [{
    key: entry.key,
    ...(typeof entry.account === "string" ? { account: entry.account } : {}),
    options: Array.isArray(entry.options) ? entry.options.filter((o): o is string => typeof o === "string" && declaredOptions.includes(o)) : [],
  }] : []));
}

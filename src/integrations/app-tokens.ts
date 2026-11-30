/**
 * App tokens LAX gets for an integration from a client ID and secret (the
 * OAuth client-credentials grant) and keeps fresh in the vault. Spotify's last
 * an hour and eBay's two, so a token the user pasted stopped working the same
 * afternoon. The agent names the token as {{NAME}} like any other secret;
 * http_request asks for it to be freshened before it resolves it.
 *
 * Built-ins only: the exchange sends the client secret to the declaration's
 * `tokenUrl`, so only an address shipped in this repo may receive it. A custom
 * integration's author could otherwise name any stored secret and any host.
 */
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { canonicalFetch } from "../tools/web-egress.js";
import type { IntegrationAuth } from "./types.js";

type ClientCredentials = Extract<IntegrationAuth, { type: "client_credentials" }>;

/** The vault as the exchange uses it. */
export interface AppTokenVault {
  get(name: string): string | undefined;
  set(name: string, value: string, service?: string): void;
}

/** Each kept token's name, with the built-in that owns it. */
const OWNERS = new Map<string, { service: string; auth: ClientCredentials }>(
  BUILTIN_INTEGRATIONS.flatMap((d) => (d.auth?.type === "client_credentials" ? [[d.auth.accessToken, { service: d.name, auth: d.auth }] as const] : [])),
);

/** Renewed this long before the service says the token expires. */
const MARGIN_MS = 60_000;
/** When each token, by name, stops counting as fresh. Unknown (a restart)
 *  counts as stale: one exchange, rather than a call failing on an old token. */
const freshUntil = new Map<string, number>();
const inFlight = new Map<string, Promise<string | null>>();

/** Whether a vault name is a token LAX keeps for a built-in. */
export function isAppToken(name: string): boolean {
  return OWNERS.has(name);
}

/**
 * Exchange the client ID and secret for a new token and store it. Null on
 * success, else why it failed, in words for the user. Reached only through
 * freshenAppTokens, which finds `auth` among the built-ins.
 */
async function refreshAppToken(service: string, auth: ClientCredentials, vault: AppTokenVault): Promise<string | null> {
  const clientId = vault.get(auth.clientId);
  const clientSecret = vault.get(auth.clientSecret);
  if (!clientId || !clientSecret) return `${service} needs its client ID and client secret saved first.`;
  const body = new URLSearchParams({ grant_type: "client_credentials", ...(auth.scope ? { scope: auth.scope } : {}) }).toString();
  let status: number;
  let text: string;
  try {
    const res = await canonicalFetch(auth.tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      timeoutMs: 10_000,
    });
    status = res.status;
    text = await res.text();
  } catch (error) {
    return `Couldn't reach ${new URL(auth.tokenUrl).host} for a ${service} token: ${(error as Error).message}`;
  }
  let answer: { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown } = {};
  try { answer = JSON.parse(text); } catch { /* not JSON: reported by status below */ }
  if (status < 200 || status >= 300 || typeof answer.access_token !== "string" || !answer.access_token) {
    const said = typeof answer.error_description === "string" ? answer.error_description : typeof answer.error === "string" ? answer.error : "";
    return `${service} refused the client ID and secret (HTTP ${status}${said ? `: ${said}` : ""}).`;
  }
  vault.set(auth.accessToken, answer.access_token, service);
  const lifetimeMs = (typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 3600) * 1000;
  freshUntil.set(auth.accessToken, Date.now() + lifetimeMs - MARGIN_MS);
  return null;
}

/**
 * Renew the kept tokens among `names` that are stale. Returns why each one
 * that could not be renewed failed; a name that is not a kept token is left
 * alone. Two calls at once share one exchange.
 */
export async function freshenAppTokens(names: readonly string[], vault: AppTokenVault): Promise<string[]> {
  const failures: string[] = [];
  for (const name of new Set(names)) {
    const owner = OWNERS.get(name);
    // A token the vault no longer holds (deleted in Secrets) is never fresh.
    if (!owner || ((freshUntil.get(name) ?? 0) > Date.now() && vault.get(name))) continue;
    let pending = inFlight.get(name);
    if (!pending) {
      pending = refreshAppToken(owner.service, owner.auth, vault).finally(() => inFlight.delete(name));
      inFlight.set(name, pending);
    }
    const failed = await pending;
    if (failed) failures.push(failed);
  }
  return failures;
}

/** Drop what is known about a token's freshness (its integration was disconnected). */
export function forgetAppToken(name: string): void {
  freshUntil.delete(name);
}

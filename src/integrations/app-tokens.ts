/**
 * Values LAX keeps in the vault for an integration so the agent can name one
 * {{NAME}} and send it as is:
 *  - an app token from a client ID and secret (the OAuth client-credentials
 *    grant). Spotify's last an hour, eBay's two and Shopify's a day, so a
 *    token the user pasted stopped working the same afternoon;
 *  - an HTTP Basic pair, base64(username:password), which a {{NAME}}
 *    placeholder cannot compute (Jira, Twilio).
 * http_request asks for them to be freshened before it resolves them.
 *
 * Built-ins only: the exchange sends the client secret to the declaration's
 * `tokenUrl`, so only an address shipped in this repo (with a site value its
 * declared pattern accepts) may receive it. A custom integration's author
 * could otherwise name any stored secret and any host.
 */
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { canonicalFetch } from "../tools/web-egress.js";
import { siteUrl } from "./site.js";
import type { IntegrationAuth, IntegrationConfig, IntegrationDeclaration } from "./types.js";

type ClientCredentials = Extract<IntegrationAuth, { type: "client_credentials" }>;
type Basic = Extract<IntegrationAuth, { type: "basic" }>;

/** The vault as the exchange uses it. */
export interface AppTokenVault {
  get(name: string): string | undefined;
  set(name: string, value: string, service?: string): void;
}

type Owner = { declaration: IntegrationDeclaration; auth: ClientCredentials | Basic };

/** Each kept value's name, with the built-in that owns it. */
const OWNERS = new Map<string, Owner>(
  BUILTIN_INTEGRATIONS.flatMap((d): Array<[string, Owner]> => {
    if (d.auth?.type === "client_credentials") return [[d.auth.accessToken, { declaration: d, auth: d.auth }]];
    if (d.auth?.type === "basic") return [[d.auth.encoded, { declaration: d, auth: d.auth }]];
    return [];
  }),
);

/** Renewed this long before the service says the token expires. */
const MARGIN_MS = 60_000;
/** When each token, by name, stops counting as fresh. Unknown (a restart)
 *  counts as stale: one exchange, rather than a call failing on an old token. */
const freshUntil = new Map<string, number>();
const inFlight = new Map<string, Promise<string | null>>();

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
  const inBody = auth.sendCredentials === "body";
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    ...(inBody ? { client_id: clientId, client_secret: clientSecret } : {}),
    ...(auth.scope ? { scope: auth.scope } : {}),
  }).toString();
  let status: number;
  let text: string;
  try {
    const res = await canonicalFetch(tokenUrl, {
      method: "POST",
      headers: {
        ...(inBody ? {} : { Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}` }),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      timeoutMs: 10_000,
      // The form body carries the client ID and secret when the service wants
      // them there; this exchange is what they are stored for.
      ...(inBody ? { approvedSecretValues: [clientId, clientSecret] } : {}),
    });
    status = res.status;
    text = await res.text();
  } catch (error) {
    return `Couldn't reach ${new URL(tokenUrl).host} for a ${service} token: ${(error as Error).message}`;
  }
  let answer: { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown; errors?: unknown } = {};
  try { answer = JSON.parse(text); } catch { /* not JSON: reported by status below */ }
  if (status < 200 || status >= 300 || typeof answer.access_token !== "string" || !answer.access_token) {
    const said = typeof answer.error_description === "string" ? answer.error_description
      : typeof answer.error === "string" ? answer.error
      : typeof answer.errors === "string" ? answer.errors : "";
    return `${service} refused the client ID and secret (HTTP ${status}${said ? `: ${said}` : ""}).`;
  }
  vault.set(auth.accessToken, answer.access_token, service);
  const lifetimeMs = (typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 3600) * 1000;
  freshUntil.set(auth.accessToken, Date.now() + lifetimeMs - MARGIN_MS);
  return null;
}

/**
 * Bring the kept values among `names` up to date: renew a stale token,
 * re-encode a Basic pair. Returns why each one that could not be made ready
 * failed; a name that is not a kept value is left alone. Two calls at once
 * share one exchange.
 */
export async function freshenAppTokens(names: readonly string[], vault: AppTokenVault): Promise<string[]> {
  const failures: string[] = [];
  for (const name of new Set(names)) {
    const owner = OWNERS.get(name);
    if (!owner) continue;
    if (owner.auth.type === "basic") {
      const failed = await encodeBasic(owner.declaration, owner.auth, vault);
      if (failed) failures.push(failed);
      continue;
    }
    // A token the vault no longer holds (deleted in Secrets) is never fresh.
    if ((freshUntil.get(name) ?? 0) > Date.now() && vault.get(name)) continue;
    let pending = inFlight.get(name);
    if (!pending) {
      pending = refreshAppToken(owner.declaration, owner.auth, vault).finally(() => inFlight.delete(name));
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

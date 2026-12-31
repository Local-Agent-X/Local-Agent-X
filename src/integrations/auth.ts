/**
 * Where an integration's credential goes, as one answer that Settings' Test
 * (connection-check.ts), the agent's instructions (registry.ts) and a personal
 * agent's connector (connectors.ts) all read. Each used to decide on its own,
 * and all three said `Authorization: Bearer`, which Discord rejects.
 */
import { asAccount, type SignInAccount } from "./accounts.js";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import type { IntegrationAuth, IntegrationConfig, OAuthSignIn } from "./types.js";

type AuthSubject = Pick<IntegrationConfig, "id" | "builtin" | "auth" | "headers" | "secretName">;

/** The primary credential each built-in's own declaration names. A saved
 *  config may point a built-in's primary at another vault entry, and the
 *  shipped `auth` still names the default. */
const SHIPPED_PRIMARY = new Map(BUILTIN_INTEGRATIONS.map((d) => [d.id, d.credentials[0]?.name ?? ""]));

const placeholder = (name: string): string => `{{${name}}}`;

/**
 * A built-in's declared auth, following a renamed primary credential. A custom
 * integration's author (the user, or the agent over POST /api/integrations)
 * gets only its primary credential placed: in a declared header that names
 * it, else as Bearer. Its declared `auth` counts only when it names that
 * primary, and it can never declare a token exchange, which would send a
 * stored secret to an address its author picked. Null when there is no
 * credential to place.
 */
export function authOf(config: AuthSubject): IntegrationAuth | null {
  const primary = config.secretName;
  if (config.builtin && config.auth) {
    if (config.auth.type !== "header") return config.auth;
    const shipped = SHIPPED_PRIMARY.get(config.id);
    return shipped && primary && shipped !== primary
      ? { ...config.auth, value: config.auth.value.split(placeholder(shipped)).join(placeholder(primary)) }
      : config.auth;
  }
  if (!primary) return null;
  if (config.auth?.type === "header" && config.auth.value.includes(placeholder(primary))) return config.auth;
  for (const [header, value] of Object.entries(config.headers ?? {})) {
    if (typeof value === "string" && value.includes(placeholder(primary))) return { type: "header", header, value };
  }
  return { type: "header", header: "Authorization", value: `Bearer ${placeholder(primary)}` };
}

/** The header a request to the integration carries its credential in, with
 *  the credential as {{NAME}}: what the agent is told to send. */
export function credentialHeader(config: AuthSubject): { header: string; value: string } | null {
  const auth = authOf(config);
  if (!auth) return null;
  if (auth.type === "header") return { header: auth.header, value: auth.value };
  if (auth.type === "basic") return { header: "Authorization", value: `Basic ${placeholder(auth.encoded)}` };
  if (auth.type === "oauth") return { header: "Authorization", value: `Bearer ${placeholder(auth.accessToken)}` };
  return auth.tokenHeader ?? { header: "Authorization", value: `Bearer ${placeholder(auth.accessToken)}` };
}

/** The vault entry LAX keeps for the integration (an exchanged token, an
 *  encoded Basic pair), or null when the agent sends a stored credential as is. */
export function keptSecretName(config: AuthSubject): string | null {
  const auth = authOf(config);
  if (auth?.type === "client_credentials" || auth?.type === "oauth") return auth.accessToken;
  return auth?.type === "basic" ? auth.encoded : null;
}

/** The credentials only LAX sends (to the token server, or encoded), never
 *  the agent. */
function lAXOnlyCredentials(auth: IntegrationAuth | null): string[] {
  if (auth?.type === "client_credentials") return [auth.clientId, auth.clientSecret];
  if (auth?.type === "basic") return [auth.username, auth.password];
  if (auth?.type === "oauth") return [auth.clientId, ...(auth.clientSecret ? [auth.clientSecret] : []), auth.refreshToken, ...signInSetupNames(auth)];
  return [];
}

/** The vault entries a sign-in integration's app is set up with besides its
 *  ID and secret: what it sends before a sign-in (the app's secret for an app
 *  token, or the token the user pasted; LAX keeps the token sent), and the ID
 *  its redirect is registered under (eBay's RuName). */
export function signInSetupNames(auth: OAuthSignIn): string[] {
  const fallback = auth.withoutSignIn;
  return [
    ...(fallback ? [fallback.type === "client_credentials" ? fallback.clientSecret : fallback.token] : []),
    ...(auth.relay?.redirectName ? [auth.relay.redirectName] : []),
  ];
}

/** The vault entries an agent's requests to the integration name. For a token
 *  exchange or a Basic pair that is the value LAX keeps, never the client
 *  secret or password behind it. */
export function agentSecretNames(config: AuthSubject & Pick<IntegrationConfig, "credentials">): string[] {
  const kept = keptSecretName(config);
  return kept ? [kept] : config.credentials.map((credential) => credential.name);
}

/** The integration's headers other than the one carrying its credential. */
export function otherHeaders(config: AuthSubject): Record<string, string> {
  const carrying = credentialHeader(config)?.header.toLowerCase();
  return Object.fromEntries(Object.entries(config.headers ?? {}).filter(([key]) => key.toLowerCase() !== carrying));
}

/** How an account is named to the agent and the user. */
export const accountName = (account: SignInAccount): string => account.account ?? "the first account";

/** The same lines for a sign-in with accounts: one is described as ever, by
 *  name when the service gave one; of several, each has its own header. */
export function describeAccountsForAgent(config: IntegrationConfig, accounts: readonly SignInAccount[]): string {
  if (accounts.length === 1) return describeAuthForAgent(asAccount(config, accounts[0]));
  const lines = accounts.map((account) => {
    const sent = credentialHeader(asAccount(config, account));
    return `- ${accountName(account)}: "${sent?.header}: ${sent?.value}"\n`;
  });
  return `Auth: ${accounts.length} accounts are signed in. Send the header of the one the user means, exactly as written (LAX keeps each current); ask when it is not clear which:\n${lines.join("")}`;
}

/** The agent's instruction lines for the integration's credentials: the
 *  header that carries one, then any other value stored for it (a host the
 *  calls need). What only LAX sends (a client secret, a Basic password) and a
 *  site address (already in the base URL) are never named. */
export function describeAuthForAgent(config: AuthSubject & Pick<IntegrationConfig, "credentials" | "site">): string {
  const sent = credentialHeader(config);
  const hidden = [...lAXOnlyCredentials(authOf(config)), ...(config.builtin && config.site ? [config.site.name] : [])];
  const others = config.credentials.map((c) => c.name)
    .filter((name) => !hidden.includes(name) && !sent?.value.includes(placeholder(name)))
    .map(placeholder);
  const kept = keptSecretName(config) ? " (LAX keeps this value current)" : "";
  return (sent ? `Auth: send the header "${sent.header}: ${sent.value}" on every call, exactly as written${kept}\n` : "Auth: none\n")
    + (others.length > 0 ? `Other values stored for it: ${others.join(", ")}\n` : "");
}

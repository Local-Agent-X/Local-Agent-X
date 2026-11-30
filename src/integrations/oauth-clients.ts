/**
 * Which app an integration's sign-in goes through (integrations/oauth-signin.ts):
 * the user's own, when they stored it, else the one LAX itself registered
 * with the service.
 *
 * LAX's own app. Its client ID is public, like the OpenAI, xAI and Anthropic
 * sign-ins' (src/auth/). A Google desktop app also has a "secret" that Google
 * says it does not treat as confidential, but this repo keeps every secret
 * out of source, so it is read from `oauth-clients.json` in the data folder:
 *   { "google": { "clientId": "....apps.googleusercontent.com", "clientSecret": "..." } }
 * A clientId there replaces the built-in one, which is how a release build or
 * a developer points LAX at an app before it is shipped. A service whose
 * desktop apps have no secret (Microsoft) needs only the ID. Until what the
 * service needs exists, LAX's own app is not set up and only the user's own
 * can sign in.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import type { OAuthSignIn } from "./types.js";

type LaxClient = NonNullable<OAuthSignIn["client"]>;

export interface OAuthClient {
  clientId: string;
  /** Absent for an app with no secret (a public client). */
  clientSecret?: string;
  /** Whose app it is: the user registered it, or LAX did. */
  own: boolean;
}

/** LAX's registered apps' public client IDs, by service. Empty until registered. */
const LAX_CLIENT_IDS: Record<LaxClient, string> = {
  google: "",
  microsoft: "",
};

function fromDataFolder(client: LaxClient): { clientId?: unknown; clientSecret?: unknown } {
  const path = join(getLaxDir(), "oauth-clients.json");
  if (!existsSync(path)) return {};
  try {
    const all = JSON.parse(readFileSync(path, "utf8")) as Record<string, { clientId?: unknown; clientSecret?: unknown }>;
    return all?.[client] ?? {};
  } catch {
    return {}; // an unreadable file is the same as none: LAX's app is not set up
  }
}

/** LAX's own app for a sign-in, or null while it is not set up (or LAX has none). */
export function laxOAuthClient(auth: Pick<OAuthSignIn, "client" | "clientSecret">): OAuthClient | null {
  if (!auth.client) return null;
  const file = fromDataFolder(auth.client);
  const clientId = typeof file.clientId === "string" && file.clientId ? file.clientId : LAX_CLIENT_IDS[auth.client];
  if (!clientId) return null;
  if (!auth.clientSecret) return { clientId, own: false };
  const clientSecret = typeof file.clientSecret === "string" ? file.clientSecret : "";
  return clientSecret ? { clientId, clientSecret, own: false } : null;
}

/** The app a sign-in uses: the user's own when what it needs is stored, else LAX's. */
export function oauthClientFor(auth: OAuthSignIn, vault: { get(name: string): string | undefined }): OAuthClient | null {
  const clientId = vault.get(auth.clientId);
  if (clientId && !auth.clientSecret) return { clientId, own: true };
  const clientSecret = auth.clientSecret ? vault.get(auth.clientSecret) : undefined;
  if (clientId && clientSecret) return { clientId, clientSecret, own: true };
  return laxOAuthClient(auth);
}

/** The form fields that name the app on a token request: its ID, and its
 *  secret when it has one. */
export function clientFields(client: OAuthClient): Record<string, string> {
  return { client_id: client.clientId, ...(client.clientSecret ? { client_secret: client.clientSecret } : {}) };
}

/** How a token request names the app: in the form, or in a Basic header for
 *  a service that wants it there (eBay). `approved` is the stored values the
 *  form then carries. */
export function clientAuth(auth: Pick<OAuthSignIn, "sendCredentials">, client: OAuthClient): {
  fields: Record<string, string>; basic?: { clientId: string; clientSecret: string }; approved: string[];
} {
  if (auth.sendCredentials === "basic" && client.clientSecret) {
    return { fields: {}, basic: { clientId: client.clientId, clientSecret: client.clientSecret }, approved: [] };
  }
  return { fields: clientFields(client), approved: client.clientSecret ? [client.clientSecret] : [] };
}

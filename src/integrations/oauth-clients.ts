/**
 * Which app an integration's sign-in goes through (integrations/oauth-signin.ts):
 * the user's own, when they stored it, else the one LAX itself registered
 * with the service.
 *
 * LAX's own app. Its client ID is public, like the OpenAI, xAI and Anthropic
 * sign-ins' (src/auth/), and is all LAX's app needs: it is a desktop app,
 * which cannot keep a secret, so PKCE proves the sign-in. Google documents a
 * desktop app's secret as optional, for the code trade and for a renewal.
 * `oauth-clients.json` in the data folder points LAX at another app, which is
 * how one is tried before its ID is shipped here:
 *   { "google": { "clientId": "....apps.googleusercontent.com", "clientSecret": "..." } }
 * `clientSecret` may be left out; one given there is sent, but only with the
 * clientId beside it. Until there is an ID, LAX's own app is not set up and
 * only the user's own can sign in.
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
  if (typeof file.clientId !== "string" || !file.clientId) {
    const clientId = LAX_CLIENT_IDS[auth.client];
    return clientId ? { clientId, own: false } : null;
  }
  const clientSecret = auth.clientSecret && typeof file.clientSecret === "string" ? file.clientSecret : "";
  return { clientId: file.clientId, ...(clientSecret ? { clientSecret } : {}), own: false };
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

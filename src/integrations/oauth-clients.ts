/**
 * Which app an integration's sign-in goes through (integrations/oauth-signin.ts):
 * the user's own, when they stored its ID and secret, else the one LAX itself
 * registered with the service.
 *
 * LAX's own app. Its client ID is public, like the OpenAI, xAI and Anthropic
 * sign-ins' (src/auth/). A desktop app's "secret" is one Google says it does
 * not treat as confidential, but this repo keeps every secret out of source,
 * so it is read from `oauth-clients.json` in the data folder:
 *   { "google": { "clientId": "....apps.googleusercontent.com", "clientSecret": "..." } }
 * A clientId there replaces the built-in one, which is how a release build or
 * a developer points LAX at an app before it is shipped. Until both exist,
 * LAX's own app is not set up and only the user's own can sign in.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import type { IntegrationAuth } from "./types.js";

type OAuth = Extract<IntegrationAuth, { type: "oauth" }>;

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  /** Whose app it is: the user registered it, or LAX did. */
  own: boolean;
}

/** LAX's registered apps' public client IDs, by service. Empty until registered. */
const LAX_CLIENT_IDS: Record<OAuth["client"], string> = {
  google: "",
};

function fromDataFolder(client: OAuth["client"]): { clientId?: unknown; clientSecret?: unknown } {
  const path = join(getLaxDir(), "oauth-clients.json");
  if (!existsSync(path)) return {};
  try {
    const all = JSON.parse(readFileSync(path, "utf8")) as Record<string, { clientId?: unknown; clientSecret?: unknown }>;
    return all?.[client] ?? {};
  } catch {
    return {}; // an unreadable file is the same as none: LAX's app is not set up
  }
}

/** LAX's own app for a service, or null while it is not set up. */
export function laxOAuthClient(client: OAuth["client"]): OAuthClient | null {
  const file = fromDataFolder(client);
  const clientId = typeof file.clientId === "string" && file.clientId ? file.clientId : LAX_CLIENT_IDS[client];
  const clientSecret = typeof file.clientSecret === "string" ? file.clientSecret : "";
  return clientId && clientSecret ? { clientId, clientSecret, own: false } : null;
}

/** The app a sign-in uses: the user's own when both halves are stored, else LAX's. */
export function oauthClientFor(auth: OAuth, vault: { get(name: string): string | undefined }): OAuthClient | null {
  const clientId = vault.get(auth.clientId);
  const clientSecret = vault.get(auth.clientSecret);
  if (clientId && clientSecret) return { clientId, clientSecret, own: true };
  return laxOAuthClient(auth.client);
}

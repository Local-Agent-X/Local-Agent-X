/**
 * The vault names that hold a built-in sign-in's client ID, and what a real
 * one looks like. A client ID is not a secret: the service shows it in every
 * sign-in address the browser opens. So a value stored under one of these
 * names that has that shape is not registered as a known secret (secrets.ts),
 * and the egress guard does not refuse requests that happen to contain it.
 *
 * The shape is what keeps that safe. A value that does not fit (the user's
 * name or password typed into the wrong box) stays a known secret, and the
 * sign-in form refuses it before it is saved (routes/bridges/integration-signin.ts).
 *
 * Only built-ins' names, written here in source: a custom integration's
 * declaration is user or agent written, and letting it name a slot would let
 * it name any secret public. public-client-ids.test.ts checks every built-in
 * sign-in's clientId is either listed here or reviewed as having no reliable
 * shape (those stay guarded like any other value).
 *
 * This module imports nothing, so the vault can read it without pulling in
 * the integration declarations.
 */

export interface ClientIdShape {
  pattern: RegExp;
  /** What the sign-in form says a real one looks like. */
  looksLike: string;
}

const HEX32: ClientIdShape = { pattern: /^[0-9a-f]{32}$/, looksLike: "32 letters and digits (0-9, a-f)" };

export const PUBLIC_CLIENT_ID_SHAPES: Readonly<Record<string, ClientIdShape>> = {
  // Entra's Application (client) ID.
  MICROSOFT_OAUTH_CLIENT_ID: {
    pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    looksLike: "a GUID such as 1b2c3d4e-0000-4a5b-8c9d-0123456789ab (Application (client) ID on the app's Overview page)",
  },
  GOOGLE_OAUTH_CLIENT_ID: {
    pattern: /^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/,
    looksLike: "a number, a dash and letters, ending in .apps.googleusercontent.com",
  },
  SPOTIFY_CLIENT_ID: HEX32,
  SHOPIFY_CLIENT_ID: HEX32,
};

/** The shape a client ID stored under `name` must have, when `name` is a
 *  built-in sign-in's client-ID slot with a known shape. */
export function clientIdShapeFor(name: string): ClientIdShape | undefined {
  return Object.prototype.hasOwnProperty.call(PUBLIC_CLIENT_ID_SHAPES, name) ? PUBLIC_CLIENT_ID_SHAPES[name] : undefined;
}

/** True when `value`, stored under `name`, is a built-in sign-in's client ID:
 *  a public identifier, not a secret. */
export function isPublicClientId(name: string, value: string): boolean {
  return clientIdShapeFor(name)?.pattern.test(value) ?? false;
}

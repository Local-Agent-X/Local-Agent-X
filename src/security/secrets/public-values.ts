// Values that look like a credential and are public by design: every visitor to
// the site is meant to have them. The one list, by the two facts there are: the
// name a value stands under, and its own format.

/** A bundler ships a variable under one of these to every browser; a
 *  publishable, public, anonymous or site key says so itself. */
const PUBLIC_NAME = /^(?:NEXT_PUBLIC|VITE|EXPO_PUBLIC|REACT_APP|NUXT_PUBLIC|GATSBY|PUBLIC)_|(?:^|_)(?:PUBLISHABLE|PUBLIC_KEY|PUBLIC_API_KEY|SITE_?KEY|ANON_KEY)(?:_|$)/i;

export function isPublicName(name: string): boolean {
  return PUBLIC_NAME.test(name);
}

/** Google's browser key (Maps, Firebase): restricted by site and not by secrecy,
 *  but in the same format as a server key, so only a name or a browser's own
 *  config file says which one it is. */
const GOOGLE_BROWSER_KEY = /^AIza[\w-]{35}$/;
/** Stripe's and Clerk's publishable key, Supabase's, PostHog's project key,
 *  Mapbox's public token. */
const PUBLISHABLE = /^(?:pk_(?:live|test)_|sb_publishable_|phc_|pk\.eyJ)/;
const JWT = /^eyJ[\w-]+\.(eyJ[\w-]+)\.[\w-]*$/;

/** The `role` a JWT's payload claims (Supabase's keys are JWTs), or null. */
export function jwtRole(value: string): string | null {
  if (value.length > 16_384) return null;
  const payload = JWT.exec(value)?.[1];
  if (!payload || payload.length > 8192) return null;
  const claims = Buffer.from(payload, "base64url").toString("utf-8");
  // `eyJ` opens an object. One that does not close is no JSON, and a parser that
  // throws for each of a long file's thousands of them is most of its time.
  if (!claims.trimEnd().endsWith("}")) return null;
  try {
    const role = (JSON.parse(claims) as { role?: unknown }).role;
    return typeof role === "string" ? role : null;
  } catch {
    return null;
  }
}

/** Public whatever name it stands under. */
export function isPublicValue(value: string): boolean {
  return PUBLISHABLE.test(value) || jwtRole(value) === "anon";
}

/** Is this setting public: by its format, or a browser key under a name that
 *  says it is one. A public name never makes a vendor's SECRET public. */
export function isPublicSetting(name: string, value: string): boolean {
  return isPublicValue(value) || (GOOGLE_BROWSER_KEY.test(value) && (isPublicName(name) || /(?:^|_)(?:FIREBASE|MAPS|BROWSER)(?:_|$)/i.test(name)));
}

/** Not masked in a file the model reads, because the model edits what it read:
 *  a mask in place of a site's own browser key breaks the edit. */
export function isShownInFiles(value: string): boolean {
  return GOOGLE_BROWSER_KEY.test(value) || isPublicValue(value);
}

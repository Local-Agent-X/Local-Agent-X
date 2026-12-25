// THE decision over a credential file's settings, two facts for each secret:
//
//   hide      the model does not see it in the output that shows it;
//   remember  it is a credential for certain, so it is hidden in every later
//             result and refused in what leaves (known-secrets.ts
//             envSecretSource), until the file no longer holds it.
//
// They need different proof. Hiding a value in one output costs a gap in one
// output. Remembering an ordinary one locks it out of every chat until the app
// restarts: a sheet's id, once hidden, was refused in the request to its own
// sheet (review of 2026-12-25). So looking random hides and never remembers.
//
//   name \ value      vendor's secret   in an address*   ordinary setting   anything else
//   password          both              both             both (weak: †)     both
//   secret            both              both             nothing ‡          both
//   key               both              both             nothing            both
//   nothing said      both              both             nothing            random: hide
//   about (_URL …)    both              both             nothing            random: hide
//   identifier (_ID)  both              both             nothing            nothing
//   public            both              both             nothing            nothing
//
//   *  a password or token in it, a signature, a webhook's path, `AccountKey=`.
//   †  a common word, a count, or another setting's own value is hidden only
//      beside its name, and never remembered (plain-value.ts isStrongValue).
//      A count of twelve digits or more is hidden anywhere, and not remembered.
//   ‡  a switch, a number, an address, a path. A word is a secret there
//      (`JWT_SECRET=my-super-secret-jwt-key`); under a key's name it is not
//      (`SORT_KEY=created_at`).

import { CREDENTIAL_PATTERNS, catalogMatches, credentialNameClass, isPlaceholderValue } from "./credential-patterns.js";
import { looksLikeKeyMaterial, looksRandom } from "./entropy-detector.js";
import { knownKeyFormatSpans } from "./known-key-formats.js";
import { isPath, isPlainValue, isStrongValue, isSwitchOrNumber, isUrl } from "./plain-value.js";
import { isPublicName, isPublicSetting, isPublicValue, isShownInFiles } from "./public-values.js";

export interface Setting { name: string; value: string }

/** One secret text of a setting, which is always hidden. */
export interface EnvSecret {
  text: string;
  /** Hidden wherever it stands; otherwise only beside its name. */
  strong: boolean;
  remember: boolean;
}

export interface EnvCredential extends Setting { secrets: EnvSecret[] }

/** A secret, and whether its name or its format proves it one. */
interface Found { text: string; proven: boolean }

/** Vendor shapes that are exact: not a label's guess, nor an address's. */
const VENDOR_SHAPES = CREDENTIAL_PATTERNS.filter((p) => !p.marker && !["generic", "database"].includes(p.type));
/** Every one of them has a sign in it or one of these; most values have neither. */
const MAY_BE_VENDORS = /[-_.:]|A[KS]IA|AIza|eyJ/;

const URL_PARTS = /^([a-z][a-z0-9+.-]{0,31}):\/\/(?:([^\s/]*)@)?([^\s?#]*)/i;
/** `name=value` inside an address or a connection string, `"name":"value"` in JSON. */
const INNER_PAIR = /(?:^|[?&;{,\s])"?([A-Za-z][\w.-]{0,64})"?\s{0,4}[=:]\s{0,4}"?([^\s"&;,}]{1,4096})/g;
const SIGNATURE = /(?:^|[-_])(?:sig|signature)$|^(?:account|shared_?access)_?key$/i;
/** Sentry's DSN carries a key every page that reports errors shows. */
const SENTRY_HOST = /^[^/]*\bsentry\b|^[^/]*\bingest\./i;

const partsOf = (value: string) => URL_PARTS.exec(value.replace(/^jdbc:/i, ""));

function vendorKeys(value: string): string[] {
  if (value.length < 16 || !MAY_BE_VENDORS.test(value)) return [];
  const found = knownKeyFormatSpans(value).map(({ start, end }) => value.slice(start, end));
  for (const shape of VENDOR_SHAPES) for (const m of catalogMatches(shape, value)) found.push(m[1] || m[0]);
  return found;
}

/** The secrets an address or a connection string carries. */
function secretsInside(value: string): Found[] {
  const found: Found[] = [];
  const url = partsOf(value);
  if (url) {
    const user = url[2] ?? "";
    const colon = user.indexOf(":");
    if (colon !== -1 && user.length > colon + 1) found.push({ text: user.slice(colon + 1), proven: true });
    else if (looksRandom(user)) found.push({ text: user, proven: !SENTRY_HOST.test(url[3]) });
    // Whoever has a webhook's path can post to it. A random part of any other
    // path is an identifier: a sheet's address has its id there.
    if (/^https?$/i.test(url[1]) && /hook/i.test(url[3])) for (const segment of url[3].split("/").slice(1)) if (looksRandom(segment)) found.push({ text: segment, proven: true });
  }
  const scheme = /^(?:Bearer|Basic|Token)\s+(\S{1,4096})$/i.exec(value);
  if (scheme && looksRandom(scheme[1])) found.push({ text: scheme[1], proven: true });
  // An address's pairs start at its `?`; before it, `https:` reads as one.
  const query = value.indexOf("?");
  const pairs = url ? (query === -1 ? "" : value.slice(query)) : /[;{]/.test(value) ? value : "";
  for (const [, name, inner] of pairs === "" ? [] : pairs.matchAll(INNER_PAIR)) {
    const cls = credentialNameClass(name);
    if (SIGNATURE.test(name) || cls === "password" || ((cls === "secret" || cls === "key") && !isPlainValue(inner))) found.push({ text: inner, proven: true });
    else if (cls === null && !url && looksLikeKeyMaterial(inner)) found.push({ text: inner, proven: false });
  }
  return found;
}

/** The parts of a named credential that are random on their own: `Bearer <t>`. */
const randomParts = (value: string): Found[] => value.split(/[\s:;,&?=@"'{}]+/).filter((p) => p !== value && looksRandom(p)).map((text) => ({ text, proven: true }));

function secretsOf({ name, value }: Setting): Found[] {
  if (value === "" || isPublicSetting(name, value)) return [];
  if (/-----BEGIN [A-Z ]{0,40}PRIVATE KEY/.test(value)) return [{ text: value, proven: true }];
  const publicName = isPublicName(name);
  const certain = [...vendorKeys(value).filter((v) => !isPublicValue(v) && !(publicName && isShownInFiles(v))).map((text) => ({ text, proven: true })), ...secretsInside(value)];
  if (publicName || isPlaceholderValue(value) || partsOf(value)) return certain;
  const cls = credentialNameClass(name);
  // The shell's own PWD is a folder.
  const named = cls === "password" ? !(/^(?:old)?pwd$/i.test(name) && isPath(value))
    : cls === "secret" ? !isSwitchOrNumber(value) && !isPath(value)
    : cls === "key" && !isPlainValue(value) && !isPath(value);
  if (named) return [{ text: value, proven: true }, ...certain, ...randomParts(value)];
  if (certain.length > 0 || cls === "identifier") return certain;
  return looksLikeKeyMaterial(value) ? [{ text: value, proven: false }] : [];
}

/** Past this an expansion is not followed: a value named fifty thousand times
 *  over is gigabytes, and no loader's. */
const MAX_EXPANDED = 1 << 16;

/** `${NAME}`, `${NAME:-default}` and `$NAME` as the loader expands them. */
function expanded(value: string, values: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 4 || value.length > MAX_EXPANDED || !value.includes("$")) return value;
  let out = "";
  let done = 0;
  for (const m of value.matchAll(/\$\{([A-Za-z_]\w*)(?::?-([^}]*))?\}|\$([A-Za-z_]\w*)/g)) {
    out += value.slice(done, m.index) + (values.get(m[1] ?? m[3]) ?? m[2] ?? m[0]);
    done = m.index + m[0].length;
    if (out.length > MAX_EXPANDED) return value;
  }
  out += value.slice(done);
  return out === value ? value : expanded(out, values, depth + 1);
}

/** What an ordinary setting of the file names: its value, and an address's user,
 *  host and database. A password equal to one says nothing where it stands. */
function ordinaryNames(settings: readonly Setting[], credentials: ReadonlySet<Setting>): Set<string> {
  const names = new Set<string>();
  for (const s of settings) {
    const url = partsOf(s.value);
    if (url) for (const part of [(url[2] ?? "").split(":")[0], ...url[3].split(/[/:]/)]) if (part !== "" && !looksRandom(part)) names.add(part);
    if (!credentials.has(s)) names.add(s.value);
  }
  return names;
}

/** The credentials among a file's settings, each with its secrets, a value that
 *  borrows another (`${BASE}`) in both its forms. */
export function envCredentials(settings: readonly Setting[]): EnvCredential[] {
  const values = new Map(settings.map((s) => [s.name, s.value]));
  const found = settings.map((setting) => {
    const full = expanded(setting.value, values);
    const both = [...secretsOf({ ...setting, value: full }), ...(full === setting.value || /^\$\{?\w+\}?$/.test(setting.value) ? [] : secretsOf(setting))];
    const proven = new Map<string, boolean>();
    for (const f of both) proven.set(f.text, f.proven || proven.get(f.text) === true);
    return { setting, proven };
  }).filter((f) => f.proven.size > 0);
  const ordinary = ordinaryNames(settings, new Set(found.map((f) => f.setting)));
  return found.map(({ setting, proven }) => ({
    ...setting,
    secrets: [...proven].map(([text, certain]) => {
      const strong = isStrongValue(text) && !ordinary.has(text);
      // The registry takes no bare count: it would mask every id like it.
      return { text, strong, remember: strong && certain && !/^\d+$/.test(text) };
    }),
  }));
}

const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::\d{1,5})?$/i;
const REGION = /^[a-z]{2}(?:-[a-z]{2,12}){1,3}-?\d{1,2}[a-z]?$/;

/**
 * Is a value the owner keeps in the vault plainly a setting, which may be
 * written into a file: a region, a bare host, an address with no credential in
 * it, or a plain word under a name that says it is no secret (`PROJECT`,
 * `SUPABASE_URL`). Everything else in the vault is a secret because the owner
 * put it there, however short and whatever it looks like.
 */
export function isStoredSetting(name: string, value: string): boolean {
  if (secretsInside(value).length > 0 || vendorKeys(value).length > 0) return false;
  if (isUrl(value) || HOSTNAME.test(value) || REGION.test(value)) return true;
  const cls = credentialNameClass(name);
  return (cls === "identifier" || cls === "about") && isPlainValue(value);
}

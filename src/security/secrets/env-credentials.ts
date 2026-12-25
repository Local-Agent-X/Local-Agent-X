// Which assignments of a credential file hold a credential, decided by facts
// about the name and the value, and which part of each value is the secret.
//
// Not a guess about running text: everything here is known to come from a file
// of settings and credentials. In order:
//  1. shipped to every browser by its name, or public by its format: no;
//  2. a value that carries a secret by its shape, under any name: a vendor's
//     key, a password or token in an address, a webhook's path, `AccountKey=`,
//     a private key, random key material;
//  3. a credential's name, unless the value is plainly a setting
//     (plain-value.ts). A password's name takes any value.
//
// `strong` is whether the text can be hidden wherever it stands. A weak one
// (`postgres`, `admin123`, `4839`) is also a word, a user or a count, and is
// hidden only where the output shows the assignment itself.

import { CREDENTIAL_PATTERNS, catalogMatches, credentialNameClass, isPlaceholderValue } from "./credential-patterns.js";
import { looksRandom } from "./entropy-detector.js";
import { knownKeyFormatSpans } from "./known-key-formats.js";
import { isPlainValue, isSwitchOrNumber } from "./plain-value.js";
import { isPublicName, isPublicValue, isShownInFiles } from "./public-values.js";

export interface Setting { name: string; value: string }

export interface EnvSecret { text: string; strong: boolean }

export interface EnvCredential extends Setting { secrets: EnvSecret[] }

/** Vendor shapes that are exact: not a label's guess, nor an address's. */
const VENDOR_SHAPES = CREDENTIAL_PATTERNS.filter((p) => !p.marker && !["generic", "database"].includes(p.type));

const URL_PARTS = /^([a-z][a-z0-9+.-]{0,31}):\/\/(?:([^\s/]*)@)?([^\s?#]*)/i;
/** `name=value` inside an address or a connection string, `"name":"value"` in JSON. */
const INNER_PAIR = /(?:^|[?&;{,\s])"?([A-Za-z][\w.-]{0,64})"?\s{0,4}[=:]\s{0,4}"?([^\s"&;,}]{1,4096})/g;
const SIGNATURE = /(?:^|[-_])(?:sig|signature)$|^(?:account|shared_?access)_?key$/i;

function vendorKeys(value: string): string[] {
  const found = knownKeyFormatSpans(value).map(({ start, end }) => value.slice(start, end));
  for (const shape of VENDOR_SHAPES) for (const m of catalogMatches(shape, value)) found.push(m[1] || m[0]);
  return found;
}

/** The secrets an address or a connection string carries. */
function secretsInside(value: string): string[] {
  const found: string[] = [];
  const url = URL_PARTS.exec(value.replace(/^jdbc:/i, ""));
  if (url) {
    const user = url[2] ?? "";
    const colon = user.indexOf(":");
    if (colon !== -1 && user.length > colon + 1) found.push(user.slice(colon + 1));
    else if (looksRandom(user)) found.push(user);
    found.push(...url[3].split("/").slice(1).filter(looksRandom));
  }
  // An address's pairs start at its `?`; before it, `https:` reads as one.
  const pairs = url ? value.slice(value.indexOf("?") === -1 ? value.length : value.indexOf("?")) : /[;{]/.test(value) ? value : "";
  if (pairs !== "") {
    for (const [, name, inner] of pairs.matchAll(INNER_PAIR)) {
      const cls = credentialNameClass(name);
      if (SIGNATURE.test(name) || cls === "password" || (cls !== null && !isPlainValue(inner))) found.push(inner);
    }
  }
  return found;
}

/** The secrets in `value` by their shape alone, whatever it is called. */
function byShape(value: string, publicName: boolean): string[] {
  if (value.includes("-----BEGIN ") && /-----BEGIN [A-Z ]*PRIVATE KEY/.test(value)) return [value];
  const found = [...vendorKeys(value).filter((v) => !isPublicValue(v) && !(publicName && isShownInFiles(v))), ...secretsInside(value)];
  if (found.length === 0 && !publicName && !isPublicValue(value) && looksRandom(value)) found.push(value);
  return found;
}

/** The parts of a named credential that are random on their own: `Bearer <t>`. */
const randomParts = (value: string): string[] => value.split(/[\s:;,&?=@"'{}]+/).filter((p) => p !== value && looksRandom(p));

function secretsOf({ name, value }: Setting): string[] {
  if (value === "" || isPublicValue(value)) return [];
  const publicName = isPublicName(name);
  const shaped = byShape(value, publicName);
  if (publicName || isPlaceholderValue(value)) return shaped;
  const cls = credentialNameClass(name);
  const isUrl = URL_PARTS.test(value.replace(/^jdbc:/i, ""));
  // The shell's own PWD is a folder.
  const named = cls === "password" ? !(/^(?:old)?pwd$/i.test(name) && /^(?:[/~]|[a-z]:[\\/])/i.test(value)) && !isUrl
    : cls === "secret" ? !isSwitchOrNumber(value) && !isUrl
    : cls === "key" && !isPlainValue(value);
  return named ? [value, ...shaped, ...randomParts(value)] : shaped;
}

/** `${NAME}`, `${NAME:-default}` and `$NAME` as the loader expands them. */
function expanded(value: string, values: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 4 || !value.includes("$")) return value;
  const out = value.replace(/\$\{([A-Za-z_]\w*)(?::?-([^}]*))?\}|\$([A-Za-z_]\w*)/g, (all, braced?: string, fallback?: string, bare?: string) =>
    values.get(braced ?? bare ?? "") ?? fallback ?? all);
  return out === value || out.length > 1 << 16 ? value : expanded(out, values, depth + 1);
}

/** What an ordinary setting of the file names: its value, and an address's user,
 *  host and database. A password equal to one says nothing where it stands. */
function ordinaryNames(settings: readonly Setting[], credentials: ReadonlySet<Setting>): Set<string> {
  const names = new Set<string>();
  for (const s of settings) {
    const url = URL_PARTS.exec(s.value);
    if (url) for (const part of [(url[2] ?? "").split(":")[0], ...url[3].split(/[/:]/)]) if (part !== "" && !looksRandom(part)) names.add(part);
    if (!credentials.has(s)) names.add(s.value);
  }
  return names;
}

function isStrong(text: string, ordinary: ReadonlySet<string>): boolean {
  if (ordinary.has(text) || text.length < 8) return false;
  return text.length >= 16 || !(isPlainValue(text) || /^[A-Za-z]+\d+$/.test(text));
}

/** The credentials among a file's settings, each with its secrets, a value that
 *  borrows another (`${BASE}`) in both its forms. */
export function envCredentials(settings: readonly Setting[]): EnvCredential[] {
  const values = new Map(settings.map((s) => [s.name, s.value]));
  const found = settings.map((s) => {
    const full = expanded(s.value, values);
    const texts = [...secretsOf({ ...s, value: full }), ...(full === s.value || /^\$\{?\w+\}?$/.test(s.value) ? [] : secretsOf(s))];
    return { setting: s, texts: [...new Set(texts)] };
  });
  const ordinary = ordinaryNames(settings, new Set(found.filter((f) => f.texts.length > 0).map((f) => f.setting)));
  return found.filter((f) => f.texts.length > 0)
    .map(({ setting, texts }) => ({ ...setting, secrets: texts.map((text) => ({ text, strong: isStrong(text, ordinary) })) }));
}

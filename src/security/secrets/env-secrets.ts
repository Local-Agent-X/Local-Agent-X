// THE decision over a credential file's settings, two facts for each secret:
//
//   hide      the model does not see it in the output that shows it;
//   remember  it is hidden in every later result and refused in what leaves
//             (known-secrets.ts envSecretSource), until its file drops it.
//
// They need different proof. Hiding a value in one output costs a gap in one
// output. Remembering an ordinary one locks it out of every chat until the app
// restarts, and nobody is shown why. So three facts remember, and no guess:
//
//   - the name ENDS in one of the closed list (credential-name-words.ts);
//   - the value is a vendor's SECRET, by its exact format;
//   - it is a credential inside an address: a password, a parameter named for
//     one, a signature, a webhook's path, `AccountKey=`.
//
//   name \ value       vendor's secret   in an address   ordinary   looks random
//   password (†)       both              both            both       both
//   secret (†)         both              both            nothing ‡  both
//   mentions one       both              both            nothing    hide
//   says nothing       both              both            nothing    hide
//   identifier         both              both            nothing    nothing
//   public             both              both            nothing    nothing
//
//   †  a common word, a count, or another setting's own value is hidden only
//      beside its name, and never remembered (plain-value.ts isStrongValue).
//      A count of twelve digits or more is hidden anywhere, and not remembered.
//   ‡  a switch, a number, an address, a path, a stand-in. A word is a secret
//      there (`JWT_SECRET=my-super-secret-jwt-key`).
//   A value in a vendor's IDENTIFIER format is one (identifier-formats.ts): it
//   does not look random, whatever its characters.

import { CREDENTIAL_PATTERNS, catalogMatches, isVendorsKey } from "./credential-patterns.js";
import { credentialNameClass } from "./credential-name-words.js";
import { looksLikeKeyMaterial, looksRandom } from "./entropy-detector.js";
import type { SecretEvidence } from "./evidence.js";
import { identifierStanding } from "./identifier-formats.js";
import { isPlaceholderValue } from "./names-not-values.js";
import { isPath, isPlainValue, isStrongValue, isSwitchOrNumber, isUrl } from "./plain-value.js";
import { isPublicName, isPublicSetting, isPublicValue, isShownInFiles } from "./public-values.js";
import { kindChanges } from "./random-texture.js";

export interface Setting { name: string; value: string }

/** One secret text of a setting, which is always hidden. */
export interface EnvSecret {
  text: string;
  /** Hidden wherever it stands; otherwise only beside its name. */
  strong: boolean;
  remember: boolean;
}

/** What hiding it rests on: proof, or care (evidence.ts). */
export function envSecretEvidence(secret: Pick<EnvSecret, "remember">): Extract<SecretEvidence, "sourced" | "setting-guess"> {
  return secret.remember ? "sourced" : "setting-guess";
}

export interface EnvCredential extends Setting { secrets: EnvSecret[] }

/** A secret, and whether one of the three facts above proves it. */
interface Found { text: string; proven: boolean }

/** Vendors' own shapes: not a label's guess, nor an address's. */
const VENDOR_SHAPES = CREDENTIAL_PATTERNS.filter((p) => isVendorsKey(p.evidence));
/** Every one of them has a sign in it or one of these; most values have neither. */
const MAY_BE_VENDORS = /[-_.:]|A[KS]IA|AIza|eyJ/;

const URL_PARTS = /^([a-z][a-z0-9+.-]{0,31}):\/\/(?:([^\s/?#]*)@)?([^\s?#]*)/i;
/** `name=value` inside an address or a connection string, `"name":"value"` in JSON. */
const INNER_PAIR = /(?:^|[?#&;{,\s])"?([A-Za-z][\w.-]{0,64})"?\s{0,4}[=:]\s{0,4}"?([^\s"&#;,}]{1,4096})/g;
const SIGNATURE = /(?:^|[-_])(?:sig|signature)$|^(?:account|shared_?access)_?key$/i;
/** Sentry's DSN carries a key every page that reports errors shows. */
const SENTRY_HOST = /^[^/]*\bsentry\b|^[^/]*\bingest\./i;
/** The start of a path whose next part is the caller's own key, as the RPC
 *  providers write it (`/v2/<key>`, `/<key>/`). Not a sheet's `/d/<id>/edit`. */
const KEY_IN_PATH = /^[^/]*\/(?:v\d+\/)?([^/]{16,})\/?$/;

/** An address's scheme, its `user:password`, and its host and path. A database's
 *  password may hold a `/`, a `?` or an `@` nobody encoded: there the last `@`
 *  ends it, but for one after a port and a path (`h:5432/db?to=a@b.c`). */
function partsOf(value: string): readonly (string | undefined)[] | null {
  const address = value.replace(/^jdbc:/i, "");
  const parts = URL_PARTS.exec(address);
  if (!parts || /^(?:https?|wss?)$/i.test(parts[1]) || (parts[2] !== undefined && !parts[3].includes("@"))) return parts;
  const from = parts[1].length + 3;
  const last = address.lastIndexOf("@");
  const user = address.slice(from, last);
  if (last < from || /\s/.test(user) || /^[^:]*:\d{1,5}[/?]/.test(user) || !/^[^@]*:/.test(user)) return parts;
  return [parts[0], parts[1], user, address.slice(last + 1).split(/[?#]/)[0]];
}

function vendorKeys(value: string): string[] {
  if (value.length < 16 || !MAY_BE_VENDORS.test(value)) return [];
  return VENDOR_SHAPES.flatMap((shape) => [...catalogMatches(shape, value)].map((m) => m[1] || m[0]));
}

/** A private key's block, and each line of it: output often shows one line. */
function pemIn(value: string): Found[] {
  const block = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY[A-Z ]{0,10}-----|$)/.exec(value)?.[0];
  if (block === undefined) return [];
  const lines = block.split(/\\+[nr]|[\r\n]+/).filter((l) => l.length >= 16 && !l.startsWith("-----"));
  return [block, ...lines].map((text) => ({ text, proven: true }));
}

/** The secrets an address or a connection string carries. */
function secretsInside(value: string): Found[] {
  const found: Found[] = pemIn(value);
  const url = partsOf(value);
  if (url) {
    const [, scheme = "", user = "", place = ""] = url;
    const colon = user.indexOf(":");
    if (colon !== -1 && user.length > colon + 1) found.push({ text: user.slice(colon + 1), proven: true });
    else if (looksRandom(user)) found.push({ text: user, proven: !SENTRY_HOST.test(place) });
    // Whoever has a webhook's path can post to it.
    if (/^https?$/i.test(scheme) && /hook/i.test(place)) {
      for (const segment of place.split("/").slice(1)) if (looksRandom(segment)) found.push({ text: segment, proven: true });
    } else if (/^(?:https?|wss?)$/i.test(scheme)) {
      const key = KEY_IN_PATH.exec(place)?.[1];
      if (key !== undefined && looksLikeKeyMaterial(key)) found.push({ text: key, proven: false });
    }
  }
  const header = /^(?:Bearer|Basic|Token)\s+(\S{1,4096})$/i.exec(value);
  if (header && looksRandom(header[1])) found.push({ text: header[1], proven: false });
  // An address's pairs start at its `?` or `#`; before it, `https:` reads as one.
  const query = value.search(/[?#]/);
  const pairs = url ? (query === -1 ? "" : value.slice(query)) : /[;{]/.test(value) ? value : "";
  for (const [, name, inner] of pairs === "" ? [] : pairs.matchAll(INNER_PAIR)) {
    const cls = credentialNameClass(name);
    if (SIGNATURE.test(name) || cls === "password" || (cls === "secret" && !isPlainValue(inner))) found.push({ text: inner, proven: true });
    else if (cls === "mentions" || cls === null) if (looksLikeKeyMaterial(inner) && identifierStanding(inner) === null) found.push({ text: inner, proven: false });
  }
  return found;
}

/** The parts of a value that are random on their own: `admin:<t>`. */
const randomParts = (value: string, proven: boolean): Found[] => value.split(/[\s:;,&?=@"'{}]+/).filter((p) => p !== value && looksRandom(p) && identifierStanding(p) === null).map((text) => ({ text, proven }));

/** Too short for looksLikeKeyMaterial, and random under a name that mentions a
 *  credential: `K0FNY6LDT9OGS8`. */
const shortKey = (value: string): boolean => /^[A-Za-z0-9+/=]{12,15}$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value) && kindChanges(value) >= 0.38;

function secretsOf({ name, value }: Setting): Found[] {
  if (value === "" || isPublicSetting(name, value)) return [];
  const standing = identifierStanding(value);
  if (standing === "always") return [];
  const publicName = isPublicName(name);
  const cls = credentialNameClass(name);
  if (standing === "half" || standing === "misnamed") return publicName || (standing === "misnamed" && cls === "identifier") ? [] : [{ text: value, proven: false }];
  const certain = [...vendorKeys(value).filter((v) => !isPublicValue(v) && !(publicName && isShownInFiles(v))).map((text) => ({ text, proven: true })), ...secretsInside(value)];
  if (publicName || isPlaceholderValue(value) || /^<[^<>]*>$/.test(value) || partsOf(value) || pemIn(value).length > 0) return certain;
  // The shell's own PWD is a folder.
  const named = cls === "password" ? !(/^(?:old)?pwd$/i.test(name) && isPath(value)) : cls === "secret" && !isSwitchOrNumber(value) && !isPath(value);
  if (named) return [{ text: value, proven: true }, ...certain, ...randomParts(value, true)];
  // Laravel's own key: what its cookies and sessions are sealed with.
  if (/^base64:[A-Za-z0-9+/]{43}=$/.test(value)) return [{ text: value, proven: true }];
  if (certain.length > 0 || cls === "identifier") return certain;
  if (cls === "mentions") return looksLikeKeyMaterial(value) || shortKey(value) ? [{ text: value, proven: false }] : randomParts(value, false);
  return standing === null && looksLikeKeyMaterial(value) ? [{ text: value, proven: false }] : [];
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
 *  host and database, but no key in its path. A password equal to one says
 *  nothing where it stands. */
function ordinaryNames(settings: readonly Setting[], credentials: ReadonlySet<Setting>): Set<string> {
  const names = new Set<string>();
  for (const s of settings) {
    const url = partsOf(s.value);
    if (url) for (const part of [(url[2] ?? "").split(":")[0], ...(url[3] ?? "").split(/[/:]/)]) if (part !== "" && !looksLikeKeyMaterial(part)) names.add(part);
    if (!credentials.has(s)) names.add(s.value);
  }
  return names;
}

/** The credentials among a file's settings, each with its secrets, a value that
 *  borrows another (`${BASE}`) in both its forms. */
export function envCredentials(settings: readonly Setting[]): EnvCredential[] {
  const values = new Map(settings.map((s) => [s.name, s.value]));
  // A file that says one setting many times over has it judged once.
  const judged = new Map<string, ReadonlyMap<string, boolean>>();
  const provenOf = (setting: Setting): ReadonlyMap<string, boolean> => {
    const key = `${setting.name}\0${setting.value}`;
    const known = judged.get(key);
    if (known) return known;
    const full = expanded(setting.value, values);
    const both = [...secretsOf({ ...setting, value: full }), ...(full === setting.value || /^\$\{?\w+\}?$/.test(setting.value) ? [] : secretsOf(setting))];
    const proven = new Map<string, boolean>();
    for (const f of both) proven.set(f.text, f.proven || proven.get(f.text) === true);
    judged.set(key, proven);
    return proven;
  };
  const found = settings.map((setting) => ({ setting, proven: provenOf(setting) })).filter((f) => f.proven.size > 0);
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

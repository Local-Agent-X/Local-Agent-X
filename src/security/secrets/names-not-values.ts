// What stands where a credential would and is none: in code and config the right
// side of `token = …` is as often a name for the credential, or a stand-in.
// The catalog's label rules ask here (credential-patterns.ts).

import { nameHoldsCredential } from "./credential-name-words.js";
import { kindChanges } from "./random-texture.js";

/** A match of the catalog, as its entry's own rules see it. */
export interface MatchInContext {
  /** The whole match, label included. */
  whole: string;
  /** What is taken for the credential: the captured value, an address's secret
   *  part, else the whole match. */
  value: string;
  /** The name the value is assigned to, as far as the line shows it
   *  (`NEXT_PUBLIC_API_KEY`, `db.password`); "" when none stands before it. */
  name: string;
  /** What stands before the value on its line, the label included, and after it. */
  before: string;
  after: string;
}

// ── A name is not a value ──
// In code and config, the right side of `token = …` is as often a NAME for the
// credential as the credential: an environment variable, a property path, a
// placeholder, a call that fetches it. Masking a name hid it from the agent and
// registered it as a secret, so every later file or request carrying the name
// was refused, in every chat, until restart. That refused the write of a TV
// remote's pairing modules (`pairing.token`, `String(key)`, 2026-11-20) and an
// app's Firebase setup (`process.env.EXPO_PUBLIC_APPCHECK_DEBUG_TOKEN`, 32
// characters, past the old 30-letter cap, 2026-11-22). Matched case-sensitively,
// which the catalog's case-insensitive regex cannot do: `MY_DB_PASSWORD` is a
// name, `xK9_mQ2…` is not.
// A name segment: an ALL_CAPS_SNAKE name of any length, or a word of letters
// with at most three digits at its end (`apiKeyV2`). A token has digits inside
// its run (`eyJ1Ijoi…`), so a dotted key such as `pk.eyJ1…` is still a value.
const ENV_NAME = "[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+";
const NAME_SEGMENT = new RegExp(`^(?:${ENV_NAME}|[A-Za-z_$][A-Za-z_$]{0,29}[0-9]{0,3})$`);
const CODE_NAME_RES: readonly RegExp[] = [
  /^\$\{/, // a template interpolation, ${{ secrets.X }}
  /^\{\{\s*[\w.-]+\s*\}\}$/, // a {{SECRET_NAME}} placeholder
  /^\$[A-Za-z_]\w*$/, // a shell variable
  /^[A-Za-z_$][\w$.]*[([]/, // a call or index: String(key), process.env["X"], os.getenv("X")
  new RegExp(`^${ENV_NAME}$`), // an environment variable's name
];

// A stand-in is not a credential either: lowercase words joined by `-` or `_`,
// no digits, one of them a placeholder word (`demo-api-key`, `your_secret_here`).
// A build worker starting its dev server with demo Firebase settings
// (`VITE_FIREBASE_API_KEY=demo-api-key`) was held for the owner's approval as
// a possible password (Shop Helper, 2026-11-27). A real key has digits or
// mixed case, so it is still read as one.
const PLACEHOLDER_VALUE = /^[a-z]+(?:[-_][a-z]+)+$/;
const PLACEHOLDER_WORD = /(?:^|[-_])(?:demo|test|testing|example|dummy|fake|placeholder|sample|changeme|your|replace|xxx+|change[-_]me)(?:[-_]|$)/;

/** Whether a Key-Value value is a stand-in, such as `demo-api-key`. */
export function isPlaceholderValue(value: string): boolean {
  const bare = value.replace(/^["'`]|["'`;)}\]]+$/g, "");
  return PLACEHOLDER_VALUE.test(bare) && PLACEHOLDER_WORD.test(bare);
}

/** A property path. Taken apart, not matched as one: a segment can be read two
 *  ways, and as one pattern thirty of them (`A_B.A_B.…`) never came to an end. */
function isPath(value: string, separator: string | RegExp = "."): boolean {
  const segments = value.split(separator);
  return segments.length > 1 && segments.every((s) => NAME_SEGMENT.test(s));
}

/** Whether a Key-Value value is a name for the credential rather than the
 *  credential. The punctuation code closes a value with is not part of it. */
export function namesWhereCredentialLives(value: string): boolean {
  const unquoted = value.replace(/^`/, "");
  const bare = unquoted.replace(/[`;)}\]]+$/, "");
  return isPath(bare) || isPath(unquoted) || CODE_NAME_RES.some((re) => re.test(bare) || re.test(unquoted));
}

// The same, told by what stands around the value. A census of 9,660 files
// (2026-12-25) found 128 matches of the label rule outside tests, nearly all of
// them code: a type (`credential: CredentialResolution`), a path with `?.` in it, a
// `${secret:NAME}` reference, a badge's address. A quoted value is a literal, and
// under a password's name words may be the password: neither is judged here but
// by what no password is.
/** `r?.credential`, `config.apiKey!`, `env.TOKEN?.trim();` */
const isPathWithMarks = (value: string): boolean => isPath(value.split("(")[0].replace(/[!?;:)}\]]{1,8}$/, ""), /[?!]?\./);
const GENERIC_TYPE = /^(?:Record|Map|Set|Array|Readonly[A-Za-z]*|Promise|Partial|Pick|Omit|Extract|Exclude)</;
const PASSWORD_NAME = /(?:password|passwd|pwd|passphrase)$/i;
/** What ends an expression, right after the value. */
const EXPRESSION_ENDS = /^(?:,|\s*(?:\?\?|\|\||&&|=>|as\b|[|})?:]))/;

/** Whether the value of a label is code that names, types or computes the
 *  credential, by the value and what stands around it. */
export function isCodeForCredential(match: MatchInContext): boolean {
  const { value } = match;
  if (namesWhereCredentialLives(value)) return true;
  if (value.includes("[REDACTED")) return false; // masked in part already: a log line's, by the thousand
  if (/^(?:\$+|&#36;)\{|^\{\{resolve:/.test(value) || (value.startsWith("`") && value.includes("${"))) return true;
  const { before } = match;
  if (/^(?:[([]|[A-Z][A-Z0-9_]*\\?\})/.test(value) && /(?:\$|&#36;)\\?\{secret:$/.test(before)) return true;
  if (/["'`]$/.test(before) || value.startsWith("`")) return false;
  if (isPathWithMarks(value) || GENERIC_TYPE.test(value)) return true;
  if (PASSWORD_NAME.test(match.name)) return false;
  return isExpression(value) || isIdentifierInCode(match) || isShortUrlParameter(value, before);
}

/** `token::make()`, `= /[a-z]+/`, `= (message.params`, `Token<Value>`, `{token:o}=e`. */
const isExpression = (value: string): boolean =>
  /^:[A-Za-z_{]|^\/[^/\s]*[\\[(]|^\([A-Za-z_$][\w$]*(?:\??\.|[[()]|$)|^[A-Z][A-Za-z]*<[A-Za-z]|^[\w$]{1,8}\}=[\w$]/.test(value);

/** A variable or a type: words run together, that say they hold a credential or
 *  stand where an expression ends. */
function isIdentifierInCode({ value, before, after }: MatchInContext): boolean {
  const bare = value.replace(/[`;)}\]!?:]+$/, "");
  const ends = bare !== value || EXPRESSION_ENDS.test(after);
  if (/^[a-z]+(?:_[a-z]+)+$/.test(bare)) return ends && nameHoldsCredential(bare);
  if (!/^[A-Za-z$]+[0-9]{0,3}$/.test(bare) || !/[a-z][A-Z]/.test(bare) || kindChanges(bare) >= 0.38) return false;
  return /credential|secret|token|password|api_?key|cookie/i.test(bare) || (ends && /[:=][ \t]$/.test(before));
}

/** `?token=<ten characters>)](https://…`: a link's own brackets carried the
 *  value past the length a credential has. */
const isShortUrlParameter = (value: string, before: string): boolean =>
  /[?&][\w.-]*=$/.test(before) && /[)\]]/.test(value) && value.split(/[)\]>]/)[0].length < 12;

// ── Stand-ins, as documentation writes them ──
const TEMPLATE = /^(?:\$\{[^}]*\}|\$[A-Z][A-Z_]*|\{\{[^}]*\}\}|\{\w+\}|<[^<>]*>|%[A-Z_]+%|\.{3})$/;

/** Whether a label's value is a stand-in: `demo-api-key`, `<your-token>`, `%TOKEN%`. */
export function isStandInValue({ value }: MatchInContext): boolean {
  if (isPlaceholderValue(value) || /^%\w+%/.test(value)) return true;
  return value.startsWith("<") && !/[A-Za-z0-9]/.test(value.replace(/<[^<>]*>/g, ""));
}

/** Whether an address carries no real sign-in: `user:pass@`, a template, or a host
 *  and port in the user's place (`http://127.0.0.1:80@evil.example`). */
export function isDocumentedSignIn({ whole }: MatchInContext): boolean {
  const [, user, password] = /:\/\/([^\s:@/"']*):([^\s@"']+)@/.exec(whole) ?? [];
  if (password === undefined) return false;
  if (TEMPLATE.test(password) || user === "{{resolve" || password.startsWith("{{resolve:")) return true;
  if (/^user(?:name)?$/i.test(user) && /^(?:pass(?:word|wd)?|pwd|pw)$/i.test(password)) return true;
  return /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})$/.test(user) && /^\d{1,5}$/.test(password);
}

/** A key written with a filler for its body, and nothing else: `ghp_xxxxxxxxxxxx`.
 *  A real key with such a run on its end is still a key. */
export const isFiller = (value: string): boolean => /x{8}|X{8}/.test(value) && value.replace(/[xX]{4,}|[^A-Za-z0-9]/g, "").length <= 12;

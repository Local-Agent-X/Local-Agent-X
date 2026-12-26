// What stands where a credential would and is none: in code and config the right
// side of `token = …` is as often a name for the credential, or a stand-in.
// The catalog's label rules ask here (credential-patterns.ts).

import { credentialNameClass, nameHoldsCredential } from "./credential-name-words.js";
import { isCamelIdentifier } from "./entropy-detector.js";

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
// `${secret:NAME}` reference, a badge's address. Two rules keep these from
// excusing a secret:
//
//   - under a password's name nothing is excused for how it LOOKS. A person
//     chose it, so it may look like anything: `Tiger.Garden22?` has the shape of a
//     path. Only what is written as a reference (`${…}`, `$NAME`, a call), or a
//     path or a name that says it leads to a credential, is none.
//   - under any other label an excuse needs the value to be made of words, or to
//     be syntax no generated value has. Letters at random are neither.
/** `r?.credential`, `config.apiKey!`, `env.TOKEN?.trim();`: a path that says it
 *  leads to a credential. `Tiger.Garden22?` leads nowhere. */
function isPathWithMarks(value: string): boolean {
  const path = value.split("(")[0].replace(/[!?;:)}\]]{1,8}$/, "");
  return isPath(path, /[?!]?\./) && path.split(/[?!]?\./).some((s) => credentialNameClass(s) !== null);
}
const GENERIC_TYPE = /^(?:Record|Map|Set|Array|Readonly[A-Za-z]*|Promise|Partial|Pick|Omit|Extract|Exclude)<[A-Za-z]/;
const PASSWORD_NAME = /(?:password|passwd|pwd|passphrase)$/i;
/** Where a program keeps its settings: `process.env.X`, `this.config.db`. */
const SETTINGS_ROOT = /^(?:process|env|environ|os|import|config|settings|options|opts|props|args|params|this|self|req|request|ctx|secrets|vault)$/;
/** What ends an expression, right after the value. */
const EXPRESSION_ENDS = /^(?:,|\s*(?:\?\?|\|\||&&|=>|as\b|[|})?:]))/;
/** How a type or a variable that is no secret's own name ends. */
const CODE_NOUN = /(?:Controller|Definition|Env|Config|Options|Settings|Props|Provider|Store|Source|Reader|Writer|Manager|Handler|Service|Resolver|Factory|Client|Request|Response|Context|Type|Ref|Signal)s?$/;
const CLOSERS = /[`;)}\]!?:]+$/;

/** Whether the value of a label is code that names, types or computes the
 *  credential, by the value and what stands around it. */
export function isCodeForCredential(match: MatchInContext): boolean {
  const { value } = match;
  if (value.includes("[REDACTED")) return namesWhereCredentialLives(value); // masked in part: a log's, by the thousand
  if (/^(?:\$+|&#36;)\{|^\{\{resolve:/.test(value) || (value.startsWith("`") && value.includes("${"))) return true;
  const { before } = match;
  if (/^(?:[([]|[A-Z][A-Z0-9_]*\\?\})/.test(value) && /(?:\$|&#36;)\\?\{secret:$/.test(before)) return true;
  if (PASSWORD_NAME.test(match.name)) return isReferenceToPassword(value);
  if (namesWhereCredentialLives(value)) return true;
  if (/["'`]$/.test(before) || value.startsWith("`")) return false;
  return isPathWithMarks(value) || GENERIC_TYPE.test(value) || isExpression(value, before) || isIdentifierInCode(match) || isBadgeToken(value, before);
}

/** What stands under a password's name and is plainly none. */
function isReferenceToPassword(value: string): boolean {
  if (GENERIC_TYPE.test(value)) return true;
  if (!namesWhereCredentialLives(value)) return false;
  const bare = value.replace(/^`/, "").replace(CLOSERS, "");
  if (/[$([{]/.test(value)) return true; // written as a reference
  return SETTINGS_ROOT.test(bare.split(".")[0]) || bare.split(".").some((s) => credentialNameClass(s) !== null);
}

/** `token::make()`, `= /^[a-z]+$/`, `= (message.params`, `Token<Value>`, `{token:o}=e`. */
function isExpression(value: string, before: string): boolean {
  if (/^:(?:\{|[A-Za-z_]\w*(?:::|[({;`]|$))/.test(value)) return before.endsWith(":");
  if (/^[\w$]{1,2}\}=[\w$]{1,2}[;,.)]/.test(value)) return true;
  return /[:=][ \t]$/.test(before) && /^\/(?:\^|\[[a-zA-Z^]|\\[a-zA-Z.]|\.[a-zA-Z]+\\)|^\([A-Za-z_$][\w$]*\??\.[A-Za-z_$]|^[A-Z][A-Za-z]*<[A-Za-z]+(?:>|$)/.test(value);
}

/** A variable or a type: words run together that say they hold a credential, or
 *  that end as code's nouns do where an expression ends. Any other words may be
 *  the secret somebody chose (`secret: TigerGardenLamp,`). */
function isIdentifierInCode({ value, before, after }: MatchInContext): boolean {
  const bare = value.replace(CLOSERS, "");
  const ends = bare !== value || EXPRESSION_ENDS.test(after);
  if (/^[a-z]+(?:_[a-z]+)+$/.test(bare)) return ends && nameHoldsCredential(bare);
  if (!/^[A-Za-z]+$/.test(bare) || !/[a-z][A-Z]/.test(bare) || !isCamelIdentifier(bare)) return false;
  return /credential|secret|token|password|api_?key|cookie/i.test(bare) || (ends && CODE_NOUN.test(bare) && /[:=][ \t]$/.test(before));
}

/** `?token=<ten characters>)](https://…`: a badge's link, whose own brackets
 *  carried the value past the length a credential has. */
const isBadgeToken = (value: string, before: string): boolean => /[?&][\w.-]*=$/.test(before) && /^[\w-]{1,11}\)\]\(https?:/.test(value);

// ── Stand-ins, as documentation writes them ──
const TEMPLATE = /^(?:\$\{[^}]*\}|\$[A-Z][A-Z_]*|\{\{[^}]*\}\}|\{\w+\}|<[^<>]*>|%[A-Z_]+%|\.{3})$/;

/** Whether a label's value is a stand-in: `demo-api-key`, `<your-token>`, `%TOKEN%`. */
export function isStandInValue({ value }: MatchInContext): boolean {
  if (isPlaceholderValue(value) || /^%[A-Z][A-Z_]*%[;)}\]]*$/.test(value)) return true;
  return value.startsWith("<") && !/[A-Za-z0-9]/.test(value.replace(/<\d?[A-Za-z][A-Za-z _-]*>/g, ""));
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

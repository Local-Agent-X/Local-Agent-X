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
const CODE_NAME = new RegExp([
  /^\$\{/, // a template interpolation, ${{ secrets.X }}
  /^\{\{\s*[\w.-]+\s*\}\}$/, // a {{SECRET_NAME}} placeholder
  /^\$[A-Za-z_]\w*$/, // a shell variable
  /^[A-Za-z_$][\w$.]*[([]/, // a call or index: String(key), process.env["X"], os.getenv("X")
  new RegExp(`^${ENV_NAME}$`), // an environment variable's name
].map((shape) => shape.source).join("|"));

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
  if (typeof separator === "string" && !value.includes(separator)) return false; // most values: nothing to take apart
  const segments = value.split(separator);
  return segments.length > 1 && segments.every((s) => NAME_SEGMENT.test(s));
}

/** The only names with a square bracket in them: an interpolation, a call or an index. */
const NAME_WITH_BRACKET = /^`?(?:\$\{|[A-Za-z_$][\w$.]*[([])/;

/** Whether a Key-Value value is a name for the credential rather than the
 *  credential. The punctuation code closes a value with is not part of it. */
export function namesWhereCredentialLives(value: string): boolean {
  if (value.includes("[")) return NAME_WITH_BRACKET.test(value); // a masked log's, by the thousand
  const unquoted = value.replace(/^`/, "");
  const bare = unquoted.replace(/[`;)}\]]+$/, "");
  const spellings = bare === unquoted ? [bare] : [bare, unquoted];
  return spellings.some((v) => isPath(v)) || spellings.some((v) => CODE_NAME.test(v));
}

// ── What excuses a value under a credential's name ──
// It is excused as a reference, written out, to a value kept elsewhere, or as
// code, and then the code AROUND it proves it: a declaration, an operator, a
// type's brackets. How the value itself looks proves nothing, since a secret may
// look like anything, and a value in quotes is a literal whatever is around it.
// A census of 9,660 files (2026-12-25) is where the code cases come from.

const PASSWORD_NAME = /(?:password|passwd|pwd|passphrase)$/i;
/** Where a program keeps its settings: `process.env.X`, `this.config.db`. */
const SETTINGS_ROOT = /^(?:process|env|environ|os|import|config|settings|options|opts|props|args|params|this|self|req|request|ctx|secrets|vault)$/;
const CLOSERS = /[`;)}\]!?:]+$/;
const bareOf = (value: string): string => value.replace(/^`/, "").replace(CLOSERS, "");

/** A declaration on the line before the label. The words prose has too count
 *  only where a statement starts. */
const DECLARES = /(?:^|[^\w.-])(?:const|let|var|function|interface|readonly|async)\s|^\s*(?:export|import|return|type|class|if|for|use|pub|private|public|static|fn|new)\b/;
/** An operator, a cast or the end of a parameter list, behind the value. */
const OPERATES = /^\s*(?:\?\?|\|\||&&|=>|\|\s|as\s)|^\)?\s*(?::|=>)/;
const isQuoted = ({ before, value }: MatchInContext): boolean => /["'`]$/.test(before) || value.startsWith("`");
/** A parameter of a generic method or behind another typed one, or a field of an
 *  object handed to a constructor. */
const IN_CALL = /[\w$]<[\w$, ]+>\([\w$]+\??: $|\([^()]*[\w$]\??: ?[\w$<>[\]| ]+, *[\w$]+\??: $|\bnew [A-Z]\w*\(/;
const inDeclaration = ({ before }: MatchInContext): boolean => DECLARES.test(before) || IN_CALL.test(before);
/** The same without the words a sentence has too: `use password: Tiger<Garden`. */
const declaresType = ({ before }: MatchInContext): boolean => /(?:^|[^\w.-])(?:const|let|var|function|interface|readonly|async)\s|^\s*(?:export\s+)?type\s+[\w$]+(?:<[^>]*>)?\s*=/.test(before) || IN_CALL.test(before);
const inExpression = (match: MatchInContext): boolean => inDeclaration(match) || OPERATES.test(match.after) || /\)+:?$/.test(match.value) && OPERATES.test(match.after.trimStart());
/** The letters of a name, however its words are joined. */
const lettersOf = (name: string): string => name.slice(name.lastIndexOf(".") + 1).replace(/[^A-Za-z0-9]/g, "").toLowerCase();

/** How a type or a variable that is no secret's own name ends. */
const CODE_NOUN = /(?:Controller|Definition|Env|Config|Options|Settings|Props|Provider|Store|Source|Reader|Writer|Manager|Handler|Service|Resolver|Factory|Client|Request|Response|Context|Type|Ref|Signal)s?$/;
const saysCredential = (word: string): boolean => /credential|secret|token|password|api_?key|cookie/i.test(word);

interface Excuse {
  name: string;
  why: string;
  /** Good in quotes too: a reference is one there as well. */
  quoted?: true;
  /** Good under a password's name, which a person chose and may have spelled
   *  like anything. */
  password?: true;
  /** A stand-in is masked where text is only shown (credential-patterns.ts). */
  standIn?: true;
  holds: (match: MatchInContext) => boolean;
}

/**
 * Every excuse there is. A new one is a row here and in excuses.test.ts, which
 * tries each kind of value in each surrounding and fails on one that is excused
 * and was not at 8fc52b645, unless its row says so.
 */
export const EXCUSES: readonly Excuse[] = [
  // ── References ──
  { name: "interpolation", why: "`${X}`, `$${X}`, `${A}:${B}`, and in HTML: a shell or a template fills it in", quoted: true, password: true, holds: isWholeInterpolation },
  { name: "interpolation and more", why: "`${account}_KEY`, `${esc(secret)}</code>`: put together too, but under a password's name the rest may be the secret", quoted: true, holds: ({ value }) => /^`?(?:\$+|&#36;)\{[^{}]*\}/.test(value) },
  { name: "template literal in a declaration", why: "`const token = `job-${id}`;`: a backtick string put together when it runs", quoted: true, holds: (m) => inDeclaration(m) && !/["']$/.test(m.before) && m.value.startsWith("`") && /\$\{[^{}]*\}/.test(m.value) },
  { name: "cloud reference", why: "`{{resolve:…}}`: AWS looks the value up", quoted: true, password: true, holds: ({ value }) => /^\{\{resolve:[^{}]+\}\}[;)}\]]*$/.test(value) },
  { name: "secret reference", why: "inside this app's `${secret:NAME}`, or the regex that reads one", quoted: true, password: true, holds: ({ value, before }) => /^(?:[([]|[A-Z][A-Z0-9_]*\\?\})/.test(value) && /(?:\$|&#36;)\\?\{secret:$/.test(before) },
  { name: "name of a variable or a path", why: "`process.env.X`, `$NAME`, `{{NAME}}`, `MY_TOKEN`, a call; under a password's name a path or a name has to lead to settings or a credential", quoted: true, password: true, holds: isNameOfValue },
  { name: "placeholder words", why: "`demo-api-key`: a placeholder's word among lowercase ones", quoted: true, password: true, standIn: true, holds: ({ value }) => isPlaceholderValue(value) },
  { name: "percent variable", why: "`%TOKEN%`: a Windows shell fills it in", quoted: true, password: true, standIn: true, holds: ({ value }) => /^%[A-Z][A-Z_]*%[;)}\]]*$/.test(value) },
  { name: "words in angle brackets", why: "`<your-token>`: documentation's own blank", quoted: true, password: true, standIn: true, holds: ({ value }) => value.startsWith("<") && !/[A-Za-z0-9]/.test(value.replace(/<([^<>]*)>/g, (all, inside: string) => (areWords(inside) ? "" : all))) },
  // ── Code, by what is around it ──
  { name: "module path", why: "`token::make(…)`, `use a::Authorization::{B`: the second colon is the path's", holds: ({ value, before }) => before.endsWith(":") && /^:(?:\{|[A-Za-z_]\w*(?:::|[({;`]))/.test(value) },
  { name: "type in a declaration", why: "`const x: Record<string, T>`: a declaration, and the type's own bracket goes on or closes", password: true, holds: (m) => ((declaresType(m) && (/: ?$/.test(m.before) || /\btype [\w$<>, ]+= $/.test(m.before))) || (/\([\w$]+\??: $/.test(m.before) && />\):$/.test(m.value))) && /[:=][ \t]$/.test(m.before) && /^[A-Z][A-Za-z]*<[A-Za-z]+(?:>[;)}\]:]*)?$/.test(m.value) && (m.value.includes(">") || /^(?:[,>]|\s*\|)/.test(m.after)) },
  { name: "destructuring", why: "`{parser:r,token:o}=e;`: pairs of short names in braces before it, and the braces are assigned from", holds: ({ value, before }) => /\{(?:[\w$]+:[\w$]{1,2},)+[\w$]+:$/.test(before) && /^[\w$]{1,2}\}=[\w$]{1,2}[;,.)]/.test(value) },
  { name: "a label inside a string", why: "`'secret:'.length)`: the quote before the value closes the one that opened before the label", quoted: true, holds: ({ value, before }) => /(["'`])[\w-]*[:=]\1$/.test(before) && /^\.[a-z]+[()]/.test(value) },
  { name: "a question about a credential", why: "`isCredential: isBearerToken`: a field that answers yes or no holds none, and what it is given asks too", holds: ({ name, value }) => /(?:^|\.)(?:is|has)[A-Z]/.test(name) && /^(?:is|has|looks)[A-Z][A-Za-z]*$/.test(bareOf(value)) && isCamelIdentifier(bareOf(value)) },
  { name: "regex in a declaration", why: "`const TOKEN = /^…$/;`: a declaration, and a whole literal, slash to slash", holds: (m) => inDeclaration(m) && /=[ \t]$/.test(m.before) && /^\/.+\/[dgimsuvy]*[;)]*$/.test(m.value) },
  { name: "cast or choice in a declaration", why: "`const token = (message.params as P)`: a declaration, an open paren, and an operator behind the path", holds: (m) => inDeclaration(m) && /^\([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/.test(m.value) && /^\s*(?:as\s|\?|\|\||&&)/.test(m.after) },
  { name: "call in a choice", why: "`x ? KEY : (localStorage.getItem('token') …`: a call whose argument the match stops at", holds: (m) => inDeclaration(m) && /^\([A-Za-z_$][\w$.]*\($/.test(m.value) },
  { name: "optional path in code", why: "`r?.credential ?? \"\"`, `config.apiKey!,`: a declaration, an operator, or a member's own line and its comma, around a path that names a credential", holds: (m) => (inExpression(m) || (/^\s*[\w$]+: $/.test(m.before) && m.value.endsWith("!") && m.after.startsWith(","))) && isMarkedPath(m.value) },
  { name: "same name again", why: "`client_secret: clientSecret`, `window.x = x;`: a field given the variable of its own name", holds: ({ name, value }) => /^[A-Za-z_$][\w$]*$/.test(bareOf(value)) && saysCredential(value) && lettersOf(name) === lettersOf(bareOf(value)) },
  { name: "argument by a credential's name", why: "`login(token=access_token)`: inside a call, and the value is one of the names credentials go by", holds: ({ before, value }) => /\([^()]*$/.test(before) && /^[a-z]+(?:_[a-z]+)+$/.test(bareOf(value)) && nameHoldsCredential(bareOf(value)) },
  { name: "typed or assigned identifier", why: "`token: AbortController): void`, `apiKey = explicitApiKey ?? y`, `credential: CredentialResolution;`: a declaration, an operator or a member's line around words that name a credential or end as code's nouns do", holds: isIdentifierInCode },
  { name: "member of an inline type", why: "`Promise<A & { token: TokenIdentity }>`, `| { ok: true; token: TokenIdentity }`: an object type on one line, proven by what stands before its brace or by its other members, around words that name a credential or end as code's nouns do", holds: isInlineMember },
  { name: "badge", why: "`[![x](https://…?token=<ten characters>)](https://…`: a README's picture, whose brackets carried the value past the length a credential has", holds: ({ name, before, value }) => name.endsWith("token") && before.includes("![") && /[?&][\w.-]*=$/.test(before) && /^[\w-]{1,11}\)\]\(https?:/.test(value) },
];

/** Behind the mask in a value, a label with a value of its own that is no mask:
 *  passed over with the first, that one stayed in sight. */
const LABEL_WITH_VALUE = /(?:credential|secret|token|pass(?:word|wd|phrase)|pwd|api[_-]?key|cookie|authorization)["']?[:=](?![ \t]*["']?.{0,7}(?:\[REDACTED|\*{4})|[ \t]*["']?<set>)[ \t]*["']?[^\s]{8}/i;

/** The first excuse a label's value has, or null: then it is taken for one. */
export function excuseOf(match: MatchInContext): Excuse | null {
  const masked = match.value.indexOf("[REDACTED"); // a log's, by the thousand
  if (masked !== -1) {
    if (!namesWhereCredentialLives(match.value) || LABEL_WITH_VALUE.test(match.value.slice(masked))) return null;
    return EXCUSES.find((e) => e.holds === isNameOfValue)!;
  }
  const password = PASSWORD_NAME.test(match.name);
  const quoted = isQuoted(match);
  return EXCUSES.find((e) => (e.quoted || !quoted) && (e.password || !password) && e.holds(match)) ?? null;
}

/** Whether the value of a label is a reference to the credential or code. */
export function isCodeForCredential(match: MatchInContext): boolean {
  const excuse = excuseOf(match);
  return excuse !== null && !excuse.standIn;
}

/** Whether it is a stand-in: `demo-api-key`, `<your-token>`, `%TOKEN%`. */
export function isStandInValue(match: MatchInContext): boolean {
  return excuseOf(match)?.standIn === true;
}

/** An interpolation from its sign to its last brace, or several, and no letter
 *  or digit beside them: `tiger${x}garden9` is not one, nor is `${Tiger` cut
 *  short. Where the match stops inside the braces, at a space, a comma or a
 *  quote, the code in them has to go on behind it to the brace. */
function isWholeInterpolation({ value, after }: MatchInContext): boolean {
  if (!/^`?(?:\$+|&#36;)\{/.test(value)) return false;
  const rest = value.replace(/(?:\$+|&#36;)\{[^{}]*\}/g, "");
  if (!/[A-Za-z0-9]/.test(rest)) return true;
  if (!/^[^{}]*\}/.test(after)) return false;
  return /^`?(?:\$+|&#36;)\{\w+:[-?+=]/.test(rest) || /^`?(?:\$+|&#36;)\{[\w$.?]+\(/.test(rest) || (/^`?(?:\$+|&#36;)\{[\w$.?]+$/.test(rest) && /^\s*[?|&+]/.test(after));
}

function isNameOfValue({ name, value }: MatchInContext): boolean {
  if (/^`?\$\{/.test(value)) return false; // whole or not: isWholeInterpolation
  if (/^process\.env\.[A-Z_][A-Z0-9_]*![;)]*$/.test(value)) return true;
  if (!namesWhereCredentialLives(value)) return false;
  if (!PASSWORD_NAME.test(name) || /[$([{]/.test(value)) return true;
  const segments = bareOf(value).split(".");
  return SETTINGS_ROOT.test(segments[0]) || segments.some((s) => credentialNameClass(s) !== null);
}

/** `r?.credential`, `config.apiKey!`, `env.TOKEN?.trim();` */
function isMarkedPath(value: string): boolean {
  const path = value.split("(")[0].replace(/[!?;:)}\]]{1,8}$/, "");
  return /[?!]/.test(value) && isPath(path, /[?!]?\./) && path.split(/[?!]?\./).some((s) => saysCredential(s));
}

function isIdentifierInCode(match: MatchInContext): boolean {
  const { value, before, after } = match;
  if (!/[:=][ \t]$/.test(before)) return false;
  const bare = bareOf(value);
  if (!/^[A-Za-z]+$/.test(bare) || !isCamelIdentifier(bare) || !(saysCredential(bare) || CODE_NOUN.test(bare))) return false;
  const member = value.endsWith(";") && /^\s*(?:[\w$]+\??: |[\w$]+ = )$/.test(before) && after.trim() === "";
  return member || inExpression(match);
}

/** What only a type stands behind: `A | {`, `A & {`, `Promise<{`, `): {`, `x?: {`, `) as {`. */
const TYPE_COMES = /(?:(?:^|[^|&])[|&]|[\w$]<|[\w$]<[\w$., ]+,|\)\s*:|\?:|\)\s+as)\s*$/;
/** A member whose type is a keyword of the type language: `at: number`, `id?: string | null`. */
const TYPED_MEMBER = /^\s*(?:readonly\s+)?[\w$]+\??:\s*(?:string|number|boolean|bigint|symbol|unknown|never|void)(?:\[\])*(?:\s*\|[^;]*)?$/;
const ANY_MEMBER = /^\s*(?:readonly\s+)?[\w$]+\??:\s*\S[^;]*$/;
const LAST_LABEL = /^\s*(?:readonly\s+)?[\w$]+\??: $/;

/** A member of an object type written on one line. Braces alone prove nothing,
 *  since an object and a YAML map have them too: a type has to stand where the
 *  brace opens, or members closed by `;` with a type's keyword among them, or
 *  the whole line is one member and its `;`. */
function isInlineMember({ value, before, after }: MatchInContext): boolean {
  const name = /^[A-Z][A-Za-z]+/.exec(value)?.[0] ?? "";
  if (!isCamelIdentifier(name) || !(saysCredential(name) || CODE_NOUN.test(name))) return false;
  const rest = value.slice(name.length) + after;
  if (!/^(?:\[\])*\s*[;,}|&]/.test(rest)) return false;
  const open = openBrace(before);
  if (open === -1) return false;
  const members = before.slice(open + 1).split(/[;,]/);
  if (!LAST_LABEL.test(members.pop()!) || !members.every((m) => ANY_MEMBER.test(m))) return false;
  const lead = before.slice(0, open);
  if (TYPE_COMES.test(lead)) return true;
  if (/^\s*(?:readonly\s+)?[\w$]+\??: $/.test(lead) && /^(?:\[\])*;?\s*\}(?:\[\])*;\s*$/.test(rest)) return true;
  const behind = /^(?:\[\])*\s*;([^{}]*)\}/.exec(rest)?.[1].split(";") ?? [];
  return [...(before.slice(open).includes(";") ? members : []), ...behind].some((m) => TYPED_MEMBER.test(m.trimEnd()));
}

/** Where the innermost brace still open at the end of `text` stands, or -1. */
function openBrace(text: string): number {
  let closed = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] === "}") closed++;
    else if (text[i] === "{" && closed-- === 0) return i;
  }
  return -1;
}

/** Written words, as a placeholder has them: `your-token`, `SecretName`, `6RandomChars`. */
function areWords(text: string): boolean {
  const words = text.replace(/^\d/, "").replace(/([a-z])([A-Z])/g, "$1 $2").split(/[\s_-]+/).filter(Boolean);
  return words.length > 0 && words.every((w) => /^(?:[A-Z]?[a-z]+|[A-Z]+)$/.test(w) && (w.length < 3 ? /^(?:a|my|of|or|to|in|id|db)$/i : /[aeiouy]/i).test(w));
}

// ── Stand-ins, as documentation writes them ──
const TEMPLATE = /^(?:\$\{[^}]*\}|\$[A-Z][A-Z_]*|\{\{[^}]*\}\}|\{\w+\}|<[^<>]*>|%[A-Z_]+%|\.{3})$/;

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

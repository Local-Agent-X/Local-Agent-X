// ── Masking error text and log lines ──
// A provider or proxy can quote the request it refused, key included, and that
// text goes to the user, the op's record and the log. It is short and read for
// its gist, so here the doubt goes the other way from redact(): anything in a
// credential's place is masked, whatever it looks like. `Bearer accessToken`
// loses a word; nothing else does.
//
// Not for chat text, tool output or memory: use redact() / redactCredentials().
//
// A leaf: logger.ts imports this, so nothing here may import anything that
// logs (error-text-mask.test.ts walks the imports).
//
// A text of 8 MB made of nothing but what may stand between a label and its value
// (GAP: spaces, quotes) throws a RangeError: the engine keeps a mark for each round
// of a repeated group. It was so at 8fc52b645, and up to 4 MB nothing throws.
//
// Every pattern is linear in the text: no two neighbouring quantifiers share a
// character they could trade, and nothing is rescanned from inside a run.
import { CREDENTIAL_KEY_NAMES, isPlainNumber, patternEvidence, redact, replacePemBlocks, type CredentialPattern } from "./credential-patterns.js";
import { hasSecretEffect } from "./evidence.js";
import { redactKnownSecrets } from "./known-secrets.js";
import { kindChanges } from "./random-texture.js";
import { forAnyLength } from "./token-search.js";

const MASK = "[REDACTED]";

/** What a value is made of, percent-encoding and `user:pass` included. */
const VALUE = String.raw`(?!%(?:25)?(?:20|09|0A|0D|22|27|3A|3D|5B))[\w.~+/=%:-]+`;
/** The same with the punctuation a password has. */
const ANY_VALUE = VALUE.replace("%:-]", "%:@!#$^*-]");
/** A mask already standing right after a value belongs to it. */
const TAIL = String.raw`(?:\[REDACTED\w*\])*`;
/** What stands between a label and its value, written out, quoted or encoded.
 *  Not the bracket of a mask, whole or shortened by the catalog (`[RED...`). */
const GAP = String.raw`(?:\\[nrt]|\\u00[23][0-9a-f]|%(?:25)?(?:20|09|0A|0D|22|27|3A|3D|5B)|&(?:quot|apos|lt|#34|#39);|[\s:=,"'<+(\{—` + "`" + String.raw`]|\[(?!RED)|\\(?![nrtu]))+`;
const ASSIGN = String.raw`(?:\\?["'])?\s*(?::|=|%3A|%3D)(?:%20|%22|[\s"'<\\(\{]|\[(?!RED))*`;

/** What follows `Bearer` in a sentence or a challenge about one. Everything
 *  else there is taken for the token. */
const BEARER_WORDS = new Set((
  "token tokens auth oauth oauth2 jwt authentication authorization scheme header headers credential credentials key keys " +
  "and or is was are not of in for with from required missing invalid expired prefix type format value " +
  "realm error error_description scope access_token refresh_token id_token token_type expires_in token-based"
).split(" "));

// Trimmed by hand: `/[.=]+$/` rescans a long run of separators from every one of them.
function trimEnd(value: string): string {
  let end = value.length;
  while (end > 0 && ".=/~+:%-_".includes(value[end - 1])) end--;
  return value.slice(0, end);
}

/** Where the full stops ending `value` start. */
function withoutStops(value: string): number {
  let end = value.length;
  while (end > 0 && value[end - 1] === ".") end--;
  return end;
}

const HAS_ALNUM = /[A-Za-z0-9]/;

function isBearerToken(value: string): boolean {
  return HAS_ALNUM.test(value) && !BEARER_WORDS.has(trimEnd(value).toLowerCase());
}

const SCHEME = /^(?:Bearer|Basic|Token|Api-?Key|Key|OAuth|Digest|Negotiate)(?:%20)?$/i;

/** A value under a credential's name: not the words that describe it
 *  ("token: expired", "authorization: allowed-by-policy"), not a count or a status. */
function isLabelledValue(value: string): boolean {
  const v = trimEnd(value);
  if (v.length <= 2 || /^[a-z]{1,14}(?:[-_][a-z]{1,14})*$/.test(v)) return false;
  return HAS_ALNUM.test(v) && !/^[A-Z]?[a-z]{1,14}$/.test(v) && !isPlainNumber(v) && !SCHEME.test(v);
}

/** A value where only prose stands around it ("Invalid API key …"): random
 *  letters and digits, never a word, a model's name or an id made of words. */
function looksRandom(value: string): boolean {
  const v = trimEnd(value);
  if (v.length < 12 || !/[A-Za-z]/.test(v)) return false;
  return kindChanges(v) >= (/\d/.test(v) ? 0.25 : 0.36);
}

/** A password: anything but one word of a sentence about it. */
function isPassword(value: string): boolean {
  return !/^[A-Z]?[a-z]{1,14}[.!]?$/.test(value) && !/^\d{1,3}$/.test(value);
}

// ── `sk-` ──
// Taken for a key wherever it stands, unless the letters before it make it the
// end of a word (`task-runner`, `disk-full`, `risk-free`).
const SK_KEY = new RegExp(String.raw`sk(?:-|%2D|\\u002d)[\w-]+(?:[%:][\w-]+)*(?:\.{3}(?=\[REDACTED))?${TAIL}`, "gi");
const WORD_BEFORE_SK = /(?:^|[^a-z])a$|(?:ta|di|de|ri|ma|ca|ba|fla|du|tu|hu|mu|kio|whi|fri|eli)$/i;
const ESCAPE_BEFORE = /(?:%[\da-f]{2}|\\[nrt]|\\u[\da-f]{4})$/i;

/** After such a word (`task-` and an id), a key that says so itself: a typed
 *  one, or a long run mixing cases and digits. */
function isKeyAfterWord(body: string): boolean {
  if (/^ant-(?:api|oat|ort|sid|admin)\d/.test(body)) return true;
  return body.split(/[-_%:]/).some((s) => s.length >= 20 && /\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s));
}

function maskSkKeys(text: string): string {
  return text.replace(SK_KEY, (match: string, at: number) => {
    const before = text.slice(Math.max(0, at - 12), at);
    if (ESCAPE_BEFORE.test(before) || !WORD_BEFORE_SK.test(before)) return MASK;
    if (isKeyAfterWord(match.slice(3))) return MASK;
    // `task-sk-…`: the word, then a key of its own.
    const inner = match.slice(3).search(/(?<![A-Za-z])sk-/);
    return inner === -1 ? match : match.slice(0, 3 + inner) + MASK;
  });
}

// ── Values named by what stands before them ──
interface LabelledShape {
  /** Group 1 is kept, group 2 is the value. */
  regex: RegExp;
  isCredential: (value: string) => boolean;
}

const KEY_WORDS = "(?:api|access|secret|private|subscription|auth)[ _-]?keys?|(?:(?:bearer|access|auth|api|refresh|session)[ _-]?)?tokens?|bearer auth|credentials?|secrets?";

const LABELLED: readonly LabelledShape[] = [
  // An Authorization header in a scheme other than Bearer: the scheme is kept.
  { regex: new RegExp(`(authorization${ASSIGN}(?:Basic|Token|Api-?Key|Key|OAuth|Digest|Negotiate)${GAP})(${VALUE})${TAIL}`, "gi"), isCredential: isBearerToken },
  { regex: new RegExp(`(authorization${ASSIGN}[A-Za-z][\\w-]{0,30}[ \\t]+)(${VALUE})${TAIL}`, "gi"), isCredential: isLabelledValue },
  { regex: new RegExp(`(Bearer${GAP})(${VALUE})${TAIL}`, "gi"), isCredential: isBearerToken },
  // Not the registered OAuth names (`urn:ietf:params:oauth:grant-type:…`).
  { regex: new RegExp(`((?<!urn:ietf:(?:params|wg):)oauth(?::|%3A))(${VALUE})${TAIL}`, "gi"), isCredential: (v) => HAS_ALNUM.test(v) },
  // A quoted JSON string under one of these is the value itself, a plain word included.
  { regex: /((?:password|passwd|secret|api_?key)\\?"\s*:\s*\\?")([^"\\]{1,512})/gi, isCredential: (v) => !v.startsWith("[REDACTED") },
  { regex: /((?:password|passwd|pwd|passphrase|\bpin)\\?["']?\s{0,4}[:=]\s{0,4}\\?["']?)((?!\[REDACTED)[^\s"',;&<>\\]+)/gi, isCredential: isPassword },
  { regex: new RegExp(`((?:${CREDENTIAL_KEY_NAMES}|subscription-key|signature|[?&](?:key|sig|auth|code))${ASSIGN})(${ANY_VALUE})${TAIL}`, "gi"), isCredential: isLabelledValue },
  // "Incorrect API key provided: …", the usual shape of a refusal; then the same with no colon.
  { regex: new RegExp(`((?:${KEY_WORDS})(?: [a-z]{1,12}){0,3} ?[:=]${GAP}?)(${VALUE})${TAIL}`, "gi"), isCredential: isLabelledValue },
  { regex: new RegExp(`((?:${KEY_WORDS}|["']key["'])${GAP})(${VALUE})${TAIL}`, "gi"), isCredential: looksRandom },
];

// ── Shapes with more than one value, or none named ──

/** One cookie of a header, `name=value`, read from its start; a Set-Cookie's
 *  attributes are none. A replacement without a callback: a log has thousands. */
const COOKIE = /(?<![^;,\s])(?!(?:path|domain|expires|max-age|samesite|priority)=)([^;,\s=]+)=[^;,\s]*/gi;

/** Every cookie of a header, not the first alone; a Set-Cookie's attributes stay. */
function maskCookies(text: string): string {
  return text.replace(/(cookie\\?["']?\s{0,4}[:=]\s{0,4}\\?["']?)([^\r\n"'\\]+)/gi, (_match, label: string, cookies: string) =>
    label + cookies.replace(COOKIE, `$1=${MASK}`));
}

/** The user part of a URL. The catalog takes `user:pass@`; this adds a key
 *  alone (`https://key@host`) and a password with a slash in it. Not a name
 *  (`git@`), nor a port and path that hold an `@` (`localhost:3000/@vite`). */
function maskUrlUsers(text: string): string {
  if (!text.includes("@")) return text;
  return text
    .replace(/(:\/\/)([^\s/@"'<>?#]{1,512})@(?=[\w[])/g, (match, slashes: string, user: string) =>
      (/^[a-z][a-z-]{0,20}$/i.test(user) || user.startsWith("[REDACTED") ? match : `${slashes}${MASK}@`))
    .replace(/(:\/\/[^\s/@:"'<>]{1,64}:)(?!\d{1,5}\/|\[REDACTED)([^\s@"'<>]{1,256})@(?=[\w[])/g, `$1${MASK}@`);
}

/** A private key whose END was cut off: what follows its BEGIN, as far as it is key. */
const PEM_CUT = /-----BEGIN [A-Z ]{0,24}PRIVATE KEY(?: BLOCK)?-----(?:(?:\\[nr]|\s)*[A-Za-z0-9+/=]{16,})*/g;

// ── Known prefixes, cut short or of no confirmed length ──
const PREFIXED: readonly RegExp[] = [
  /(?<![\w.-])eyJ[\w-]{6,}\.[\w.-]*/g, // a JWT cut short, or an encrypted one
  /(?<![A-Za-z0-9])(?:xai|csk|pplx|nvapi)-\w{16,}[\w-]*/g, // not `xai-grok-4-fast`
  /(?<![A-Za-z0-9])(?:gsk|hf|fw|r8|whsec)_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9])AIza[\w-]{8,}/g,
  /(?<![\w+/])AQ\.[\w-]{20,}/g, // the newer Gemini key: the prefix is all that is known
  /(?<!\w)ya29\.[\w.-]{8,}/g,
  /(?<![\w-])[0-9a-f]{32}\.[\w-]{20,}/g, // Ollama Cloud, as reported; no source found
].map(forAnyLength);

/** What the shapes above looked at and left: the catalog, which runs last and
 *  judges by length, must not take the reason of a failure after all ("refused
 *  the token: invalid_auth"), nor a database address with no sign-in in it. */
function alreadyJudged(pattern: CredentialPattern, value: string): boolean {
  if (pattern.anyValue) return !isLabelledValue(value);
  return patternEvidence(pattern) === "connection" && !/[@?]/.test(value);
}

/** The shapes of this file: a key by its prefix, or what a label names. */
const hides = (evidence: "format" | "label"): boolean => hasSecretEffect(evidence, "hide:error-text");

/** Every value of one shape masked. Not `replace` with a callback, which writes
 *  the whole text again for a match that stays as it is. */
function maskShape(text: string, { regex, isCredential }: LabelledShape): string {
  let out = "";
  let done = 0;
  regex.lastIndex = 0; // the shape's own regex: read from the start, whatever ended the last text
  for (let found = regex.exec(text); found; found = regex.exec(text)) {
    const [match, kept, value] = found;
    if (!isCredential(value)) continue;
    // The full stop of the sentence is not the value's, unless a mask follows it.
    const ownsAll = match.length > kept.length + value.length;
    out += text.slice(done, found.index + kept.length) + MASK + (ownsAll ? "" : value.slice(withoutStops(value)));
    done = found.index + match.length;
  }
  return done === 0 ? text : out + text.slice(done);
}

const maskLabelled = (text: string): string => LABELLED.reduce(maskShape, text);

/** Error text or a log line with every credential in it masked: the user's
 *  stored values, then anything standing where a credential stands. */
export function maskErrorText(text: string): string {
  let out = redactKnownSecrets(text, "hide:error-text");
  if (hides("format")) out = maskSkKeys(replacePemBlocks(out, () => MASK).replace(PEM_CUT, MASK));
  if (hides("label")) out = maskLabelled(maskUrlUsers(maskCookies(out)));
  if (hides("format")) for (const regex of PREFIXED) out = out.replace(regex, MASK);
  return redact(out, alreadyJudged, "hide:error-text");
}

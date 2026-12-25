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
// Every pattern is linear in the text: no two neighbouring quantifiers share a
// character they could trade, and nothing is rescanned from inside a run.
import { CREDENTIAL_KEY_NAMES, redact } from "./credential-patterns.js";
import { redactKnownSecrets } from "./known-secrets.js";

const MASK = "[REDACTED]";

/** What a value is made of, percent-encoding and `user:pass` included. */
const VALUE = String.raw`(?!%(?:20|09|0A|0D|22|3A|3D))[\w.~+/=%:-]+`;
/** A mask already standing right after a value belongs to it. */
const TAIL = String.raw`(?:\[REDACTED\w*\])*`;
/** What stands between a label and its value, written out, quoted or encoded. */
const GAP = String.raw`(?:\\[nrt]|%(?:20|09|0A|0D|22|3A|3D)|[\s:=,"'<+]|\\(?![nrt]))+`;
const ASSIGN = String.raw`(?:\\?["'])?\s*(?::|=|%3A|%3D)(?:%20|%22|[\s"'<\\])*`;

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

const HAS_ALNUM = /[A-Za-z0-9]/;

function isBearerToken(value: string): boolean {
  return HAS_ALNUM.test(value) && !BEARER_WORDS.has(trimEnd(value).toLowerCase());
}

const SCHEME = /^(?:Bearer|Basic|Token|Api-?Key|Key|OAuth|Digest|Negotiate)(?:%20)?$/i;

/** A value under a credential's name: not a word that describes it
 *  ("password: incorrect") and not a count or a status. */
function isLabelledValue(value: string): boolean {
  const v = trimEnd(value);
  return v.length > 2 && HAS_ALNUM.test(v) && !/^[A-Z]?[a-z]{1,14}$/.test(v) && !/^\d{1,6}$/.test(v) && !SCHEME.test(v);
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

const LABELLED: readonly LabelledShape[] = [
  // An Authorization header in a scheme other than Bearer: the scheme is kept.
  { regex: new RegExp(`(authorization${ASSIGN}(?:Basic|Token|Api-?Key|Key|OAuth|Digest|Negotiate)${GAP})(${VALUE})${TAIL}`, "gi"), isCredential: isBearerToken },
  { regex: new RegExp(`(Bearer${GAP})(${VALUE})${TAIL}`, "gi"), isCredential: isBearerToken },
  // Not the registered OAuth names (`urn:ietf:params:oauth:grant-type:…`).
  { regex: new RegExp(`((?<!urn:ietf:(?:params|wg):)oauth(?::|%3A))(${VALUE})${TAIL}`, "gi"), isCredential: (v) => HAS_ALNUM.test(v) },
  { regex: new RegExp(`((?:${CREDENTIAL_KEY_NAMES}|[?&](?:key|sig|signature|auth|code))${ASSIGN})(${VALUE})${TAIL}`, "gi"), isCredential: isLabelledValue },
];

// ── Known prefixes, cut short or of no confirmed length ──
const PREFIXED: readonly RegExp[] = [
  /(?<![\w.-])eyJ[\w-]{6,}(?:\.[\w-]*)+/g, // a JWT cut short, or an encrypted one
  /(?<![A-Za-z0-9])(?:xai|csk|pplx|nvapi)-\w{16,}[\w-]*/g, // not `xai-grok-4-fast`
  /(?<![A-Za-z0-9])(?:gsk|hf|fw|r8|whsec)_[A-Za-z0-9]{16,}/g,
  /(?<![A-Za-z0-9])AIza[\w-]{8,}/g,
  /(?<![\w+/])AQ\.[\w-]{20,}/g, // the newer Gemini key: the prefix is all that is known
  /(?<!\w)ya29\.[\w.-]{8,}/g,
  /(?<![\w-])[0-9a-f]{32}\.[\w-]{20,}/g, // Ollama Cloud, as reported; no source found
];

/** Error text or a log line with every credential in it masked: the user's
 *  stored values, then anything standing where a credential stands. */
export function maskErrorText(text: string): string {
  let out = maskSkKeys(redactKnownSecrets(text));
  for (const { regex, isCredential } of LABELLED) {
    out = out.replace(regex, (match: string, kept: string, value: string) => (isCredential(value) ? kept + MASK : match));
  }
  for (const regex of PREFIXED) out = out.replace(regex, MASK);
  return redact(out);
}

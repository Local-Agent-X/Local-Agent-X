// ── Credential shapes that are masked but never reported ──
// `redact()` runs these before the catalog (credential-patterns.ts). They reach
// what the catalog's length floors and word boundaries leave readable: a short
// key, a short Bearer or `oauth:` value, a key with `-` or `_` in its body, a
// key glued onto the text before it.
//
// They are kept out of CREDENTIAL_PATTERNS on purpose. A catalog match also
// blocks egress, asks the owner and registers the value as a secret, and a
// short value is too weak a sign for any of that. Masking one costs a word.
//
// The prefix alone never decides: `task-runner`, `sk-learn` and `sk-SK` carry
// `sk-` too, and "a Bearer token" is prose. Each shape is judged on its value.

/** Mask a secret value: prefix only, never suffix. */
export function maskValue(value: string): string {
  if (value.length <= 12) return "[REDACTED]";
  return value.slice(0, 4) + "...[REDACTED]";
}

/** Four characters of a short value are too much of it to show. */
function maskLoose(value: string): string {
  return value.length < 20 ? "[REDACTED]" : maskValue(value);
}

interface MaskShape {
  /** Group 1 is the text kept in front of the value, group 2 the value. */
  regex: RegExp;
  isCredential: (value: string) => boolean;
}

const always = (): boolean => true;

// ── Prose after `Bearer` / `oauth:` ──
// Words, acronyms and their compounds ("token", "JWT", "access_token",
// "token-based"), and an ALL_CAPS name for the credential. A lowercase run past
// 14 letters ("authentication") is no longer taken for a word.
const PROSE_WORD = "(?:[A-Z]?[a-z]{1,14}|[A-Z]{1,5}s?)";
const PROSE = new RegExp(`^${PROSE_WORD}(?:[-_/]${PROSE_WORD})*$`);
const CAPS_NAME = /^[A-Z]+(?:_[A-Z]+)+$/;
/** What follows `Authorization: Bearer` when it is described, not sent. */
const HEADER_WORD = /^(?:tokens?|headers?|auth|authentication|authorization|scheme|credentials?|keys?|realm|error)$/i;

function bare(value: string): string {
  return value.replace(/[.=/~+-]+$/, "");
}

function isTokenNotProse(value: string): boolean {
  const v = bare(value);
  return v.length >= 4 && !PROSE.test(v) && !CAPS_NAME.test(v);
}

function isHeaderValue(value: string): boolean {
  const v = bare(value);
  return v.length > 0 && !HEADER_WORD.test(v) && !CAPS_NAME.test(v);
}

// ── `sk-` and `xai-` bodies ──
// A segment of a slug: a word with at most two digits after it (`runner`,
// `cube1`), a region code, a small number or year, a version.
const SLUG_SEGMENT = /^(?:[A-Z]?[a-z]{1,14}|[a-z]{3,14}\d{1,2}|[A-Z]{2}|\d{1,4}|v\d{1,3})$/;
/** `sk-ant-api03-` with nothing after it names a kind of key. */
const TYPE_TAG_ONLY = /^(?:ant|proj|svcacct)-(?:(?:api|oat|ort|sid|admin)\d{0,2})?-*$/;
const TYPED = /^(?:ant|proj|svcacct)-/;

function randomSegments(body: string): string[] {
  return body.split(/[-_]+/).filter((s) => s && !SLUG_SEGMENT.test(s));
}

/** `sk-…` standing on its own. */
function isSkKey(value: string): boolean {
  const body = value.slice(3);
  if (TYPED.test(body)) return !TYPE_TAG_ONLY.test(body);
  return /^\d{4,}$/.test(body) || randomSegments(body).length > 0;
}

/** 32 or more characters mixing cases and digits. An id after a word (`task-`
 *  and a uuid, a hash, a ULID or a nanoid) is none of these. */
function isLongMixedRun(segment: string): boolean {
  return segment.length >= 32 && /[a-z]/.test(segment) && /[A-Z]/.test(segment) && /\d/.test(segment);
}

/** `…sk-…` or `…xai-…` right after a letter or digit, where the prefix may be
 *  the end of a word (`task-`, `disk-`), so the body has to say it is a key. */
function isGluedKey(value: string): boolean {
  const body = value.slice(value.indexOf("-") + 1);
  const random = randomSegments(body);
  if (/^ant-/.test(body)) return random.some((s) => !/^(?:api|oat|ort|sid|admin)\d{0,2}$/.test(s));
  const typed = /^(?:proj|svcacct|admin|or-v1)-(.*)/.exec(body);
  // A uuid is 36 characters, in runs of at most 12.
  if (typed) return random.some((s) => s.length >= 16) || (typed[1].length >= 40 && random.length > 0);
  return random.some(isLongMixedRun);
}

// An escape or a percent-encoding can end in a letter (`\n`, `%3D`), which is
// not a word the key belongs to.
const ON_ITS_OWN = String.raw`(?:(?<![A-Za-z0-9])|(?<=%[\dA-Fa-f]{2}|\\[nrt]|\\u[\dA-Fa-f]{4}))`;
// A value this module or the catalog already masked is left as it is.
const UNMASKED_END = String.raw`(?![\w.~+/=-]|\[REDACTED)`;

const MASK_SHAPES: readonly MaskShape[] = [
  // JWT: `eyJ` is base64 of `{"`. On its own any dotted continuation will do;
  // glued, the payload has to start the same way (`keyJsonSerializer.parse`), and
  // it goes first, or its payload alone would be taken for one on its own.
  { regex: /()((?<=[A-Za-z0-9])eyJ[\w-]{8,4096}\.eyJ[\w-]*(?:\.[\w-]*)?)/g, isCredential: always },
  { regex: /()((?<![A-Za-z0-9])eyJ[\w-]{8,}\.[\w-]{4,}(?:\.[\w-]*)*)/g, isCredential: always },
  { regex: new RegExp(`()(${ON_ITS_OWN}sk-[\\w-]+)(?![\\w-]|\\.\\.\\.\\[REDACTED)`, "g"), isCredential: isSkKey },
  { regex: new RegExp(`()(${ON_ITS_OWN}xai-[\\w-]+)`, "g"), isCredential: (v) => randomSegments(v.slice(4)).some((s) => s.length >= 12) },
  { regex: /()((?<=[A-Za-z0-9])(?:sk|xai)-[\w-]+)/g, isCredential: isGluedKey },
  // Google: an API key cut short, a whole one glued onto text (but not four
  // letters inside a base64 blob), the newer `AQ.` key, an OAuth access token.
  { regex: /()((?<![\w+/])AIza[\w-]{8,})/g, isCredential: always },
  { regex: /()(AIza(?<![A-Za-z0-9+/]{24}AIza)[\w-]{35}(?![\w-]))/g, isCredential: always },
  { regex: /()((?<![\w+/])AQ\.[\w-]{20,})/g, isCredential: (v) => /\d/.test(v) },
  { regex: /()((?<!\w)ya29\.[\w.-]{8,})/g, isCredential: always },
  // A header's value, whatever its length. Without a scheme it needs a digit
  // and no call after it: `authorization: getHeader()` is code.
  {
    regex: new RegExp(String.raw`(authorization\\?["']?\s*[:=]\s*\\?["']?(?:Bearer|Basic|Token)(?:\s+|%20))([\w.~+/=-]+)${UNMASKED_END}`, "gi"),
    isCredential: isHeaderValue,
  },
  {
    regex: new RegExp(String.raw`(authorization\\?["']?\s*[:=]\s*\\?["']?)([\w.~+/=-]{4,})${UNMASKED_END}(?![([])`, "gi"),
    isCredential: (v) => /\d/.test(v) && isTokenNotProse(v),
  },
  { regex: new RegExp(String.raw`(Bearer(?:\s+|%20))([\w.~+/=-]+)${UNMASKED_END}`, "gi"), isCredential: isTokenNotProse },
  { regex: new RegExp(String.raw`(oauth:)([\w.-]+)${UNMASKED_END}`, "gi"), isCredential: isTokenNotProse },
];

/** `text` with every mask-only shape masked, the words around it kept. */
export function maskLooseShapes(text: string): string {
  let out = text;
  for (const { regex, isCredential } of MASK_SHAPES) {
    out = out.replace(regex, (match: string, kept: string, value: string) => (isCredential(value) ? kept + maskLoose(value) : match));
  }
  return out;
}

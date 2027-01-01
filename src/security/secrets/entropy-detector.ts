/**
 * Shannon-entropy detector for UNKNOWN secrets.
 *
 * Regex/known-shape detection (credential-patterns.ts) only catches secrets
 * with a recognizable prefix or surrounding keyword. It misses a bare random
 * token — e.g. a 40-char base64 API key with no `sk-`/`ghp_`/`AKIA` marker.
 * This pass flags contiguous high-entropy runs that look like raw key material.
 *
 * ── FP/FN tradeoff (read before tuning) ──────────────────────────────────────
 * A false positive here BLOCKS A LEGITIMATE EGRESS (this feeds the http egress
 * guard via scanForSecrets), so the bias is hard toward NOT flagging. We accept
 * false NEGATIVES to buy that: a run is flagged ONLY when every guard below
 * holds, and several benign-but-high-entropy shapes are explicitly excluded
 * even though a real secret could (rarely) wear the same costume:
 *   - UUIDs (8-4-4-4-12) — ubiquitous IDs, not secrets.
 *   - Git SHA-1 (40 hex), MD5 (32 hex), SHA-256 (64 hex), SHA-512 (128 hex), and
 *     integrity digests (`sha512-<base64>`, integrity-digest-spans.ts) — content hashes. Yes,
 *     a 64-hex *could* be a real secret; we skip it to keep FP near zero. That
 *     is a deliberate FN: a hex secret of exactly hash length sails through.
 *   - lowercase-only-alphanumeric runs (no uppercase) — opaque IDs like macOS
 *     temp-dir names, nanoids, and slugs, NOT secrets. A real base64-alphabet
 *     secret almost always mixes case; requiring mixed case removes this whole
 *     benign-ID FP class (FN: an all-lowercase secret slips, accepted).
 *   - hex or base64 that decodes to mostly-printable text: an encoding OF TEXT. Per
 *     bits/char alone this is indistinguishable from a real token (b64 of
 *     English ~4.4 bits/char), so we decode and skip runs that round-trip to
 *     >85% printable ASCII. Real key material decodes to high-binary bytes
 *     (~40-50% printable). FN accepted: a secret that happens to be base64 of
 *     printable text slips through (rare for raw key bytes).
 *   - a base64 run that opens with a file format's signature (an image, an
 *     archive, a font): see encoded-file-spans.ts. FN accepted: a key someone
 *     deliberately wrapped in a file header, which the decode engine still reads.
 * The thresholds (length floors + bits/char) are set ABOVE where natural
 * language, file paths, CSS/minified-code soup land, so those stay clean. They
 * are intentionally conservative, not maximally sensitive — known-shape
 * detection remains the primary control.
 */

import { kindChanges } from "./random-texture.js";
import { hexWordRuns, isStdBase64Char, isUrlBase64Char, paddedClassRuns } from "./char-runs.js";
import { encodedFileSpans } from "./encoded-file-spans.js";
import { integrityDigestSpans } from "./integrity-digest-spans.js";

export interface EntropyMatch {
  startIndex: number;
  endIndex: number;
  value: string;
}

// Length floors. A real random base64 token is >=24 chars; hex key material is
// >=32 nibbles (128-bit). Shorter runs are too cheap to brute-force-distinguish
// from words/IDs and are the bulk of FP risk, so they're below the floor.
const MIN_BASE64_LEN = 24;
const MIN_HEX_LEN = 32;

// Bits/char thresholds. Max entropy is log2(alphabet): ~6 for base64-ish (64
// symbols), 4 for hex (16 symbols). Natural text and most identifiers sit well
// under these; random key material sits near the ceiling. base64-ish at >=4.0
// and hex at >=3.0 cleanly separates secrets from prose/paths/CSS in practice.
const MIN_BASE64_ENTROPY = 4.0;
const MIN_HEX_ENTROPY = 3.0;

// base64url-ish run: a contiguous body of [A-Za-z0-9_-] with `=` only as
// TRAILING padding. NOTE the deliberate omission of `+` and `/`:
//   - `=` out of the body means a `word=blob` pair (e.g. `note=aGVs…`) splits
//     into `word` + `blob`, so the payload is decoded/measured on its own.
//   - `/` out of the body means a file path (`src/security/foo`) is NOT captured
//     as one giant run — paths were the worst FP source. Standard-base64 tokens
//     that contain `/`/`+` get split here (accepted FN: real tokens are
//     overwhelmingly base64url or bare alphanumeric, which this still catches).
// Hex is handled separately so a pure-hex run uses the hex floor/threshold.
// Both are found by char-runs.ts (a character loop: a greedy regex over a
// multi-megabyte run overflows V8's backtrack stack).
const BASE64_RUN_MIN = 20; // [A-Za-z0-9_-]{20,}={0,2}
const HEX_RUN_MIN = 24; // \b[0-9a-fA-F]{24,}\b

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Shannon entropy in bits per character of `s`. */
function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let bits = 0;
  const n = s.length;
  for (const count of freq.values()) {
    const p = count / n;
    bits -= p * Math.log2(p);
  }
  return bits;
}

// Hash lengths we deliberately skip (git SHA-1=40, MD5=32, SHA-256=64,
// SHA-512=128: a Yarn lockfile's `checksum:`). Listed so the intent is
// explicit; see the FN note in the file header.
const HASH_HEX_LENGTHS = new Set([32, 40, 64, 128]);

function isExcludedHex(run: string): boolean {
  if (HASH_HEX_LENGTHS.has(run.length)) return true;
  // Hex OF TEXT, the hex twin of the base64-of-prose rule below: a download
  // link that encodes its asset path (kenney.nl/download-link/6173736574732f...
  // is "assets/...") was refused as a secret (2026-11-01). Key material
  // decodes to random bytes, about 37% printable.
  if (run.length % 2 === 0 && printableRatio(Buffer.from(run, "hex")) > PRINTABLE_TEXT_RATIO) return true;
  return false;
}

// Fraction of decoded bytes that are printable ASCII above which we treat a
// base64 run as encoded TEXT (prose), not raw key material. Real random key
// bytes land near 0.4; English text round-trips to ~1.0.
const PRINTABLE_TEXT_RATIO = 0.85;

function printableRatio(buf: Buffer): number {
  if (buf.length === 0) return 1;
  let printable = 0;
  for (const b of buf) {
    // Printable ASCII range plus common whitespace (tab/newline/return).
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) printable++;
  }
  return printable / buf.length;
}

// A kebab/snake/path slug: 3+ segments split on `-` `_` `/` `.` that are each
// purely lowercase-alphanumeric (no uppercase, no `+`/`/`). Real base64url key
// material effectively never wears this costume — across 50k random tokens,
// zero matched — but human-readable slugs (`sk-supplement-formula-2026-batch`)
// and lowercase file paths (`src/security/credential-patterns.ts`, captured as
// one run because `/` is a base64 char) do, and their per-char entropy clears
// the threshold. Excluding them kills the slug/path FP that bricked agent runs.
function isSlug(run: string): boolean {
  const parts = run.split(/[-_/.]/);
  if (parts.length < 2 || parts.some(p => p.length === 0)) return false;
  if (parts.length >= 3 && (parts.every(p => /^[a-z0-9]+$/.test(p)) || isWordSlug(parts) || isWordPath(parts))) return true;
  if (parts.length === 2 && isNamePair(parts)) return true;
  return isHashedName(run);
}

// Two names joined by one separator: `Calcium-HealthProfessional`. A build was
// stopped for approval on a data file citing NIH fact sheets, whose pages are
// named that way (label-check, 2026-11-21). With only two parts the slug rules
// above did not apply. Each part must be spelled as words: a word is three
// letters or more, lowercase after its first, and holds a vowel; a number may
// follow a word. isCamelIdentifier is too loose for a pair (it passes
// `HYQyvJgnoEjezVyrsjS`: single capitals and `y` as a vowel), so this has its
// own shape. Measured on 300k random 24-48 character keys per alphabet, the
// keys this rule clears that were flagged before: base64url 0, letters and
// digits 0, letters with one hyphen 1, letters with one underscore 2.
// One digit at a time: in fours, a long row of them was tried in every way to cut it.
const WORDS_NAME = /^[A-Z]?[a-z]{2,}(?:[A-Z][a-z]{2,}|[0-9])*$/;
function isNamePair(parts: string[]): boolean {
  const name = (p: string) => p.length >= 4 && WORDS_NAME.test(p) && (p.match(/[A-Z]?[a-z]+/g) ?? []).every(w => /[aeiou]/i.test(w));
  return parts.every(name);
}

// The same costume in title or upper case: every part a word (`Source`, `POV`,
// `code`) or a number, 3+ characters each. TB2 build-pov-ray (2026-10-27): the
// download URL's `Official-POV-Ray_Source_Code` segment cleared the entropy
// floor and the request was refused as carrying a token. A random key's parts
// mix case inside a word (`xK9q`), so they almost never all read as words; the
// length floor keeps 1-2 character parts, which do by chance, from counting.
const WORD_PART = /^(?:[A-Z]?[a-z]+|[A-Z]+|[0-9]+)$/;
function isWordSlug(parts: string[]): boolean {
  return parts.every(p => p.length >= 3 && WORD_PART.test(p));
}

// A path or slug mixing those styles: lowercase parts, title-case words and
// CamelCase names (`date-fns/esm/fp/eachDayOfIntervalWithOptions/index`,
// `sculptmap256_Dekker_FloydSteinberg`), with at least one part that is not
// all lowercase so the lowercase rule above stays the one for those.
function isWordPath(parts: string[]): boolean {
  const wordish = (p: string) => /^[a-z0-9]+$/.test(p) || (p.length >= 3 && WORD_PART.test(p))
    || /^[A-Z][a-z]$/.test(p) && /[aeiouy]/.test(p) || isCamelIdentifier(p);
  return parts.every(wordish) && parts.some(p => isCamelIdentifier(p) || (p.length >= 3 && /[A-Z]/.test(p)));
}

// A bundler's content-hashed file name: words, a separator, then an
// 8-character hash (`index-Bq3x8Zk2`, `temporary-directory-CwHp0_NW`: Vite and
// Rollup's default, base64url, so the hash can hold `-` and `_` itself). The
// hash is random, but 8 characters are too few to be a key, and a site's built
// assets are what an agent downloads from it.
function isHashedName(run: string): boolean {
  if (run.length < 11 || !/[-_.]/.test(run[run.length - 9])) return false;
  const word = (p: string) => /^[A-Za-z]{2,}$/.test(p) && /[aeiouy]/i.test(p) && (WORD_PART.test(p) || isCamelIdentifier(p));
  return run.slice(0, -9).split(/[-_/.]/).every(word);
}

// The word costume with no separators: a CamelCase identifier, every part a
// word (`Luminosity`, `GL`, `Of`, `U` in `USync`, `S2S`) or a number (`ISO9075`),
// every part that is not an acronym or a number holding a vowel, a short part
// (under three letters) for every three, and at most one number. A Three.js
// download (2026-11-03) was held for approval as carrying a token because its
// file was `LuminosityHighPassShader.js`; the node_modules corpus test
// (entropy-corpus.test.ts) found the other shapes.
//
// Measured with the path and hashed-name rules, per 300k random 20-48
// character tokens: base64url 28, base64 30, letters and digits 69, letters
// only 773; known key formats and the user's stored secrets are caught by
// their own passes regardless.
const CAMEL_PART = /^(?:[A-Z][a-z]+|[a-z]{2,}|[A-Z]+|[0-9]+|[A-Z]+[0-9][A-Z]+)$/;
export function isCamelIdentifier(run: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(run)) return false;
  const parts = run.match(/[A-Z]+[0-9][A-Z]+(?![a-z])|[A-Z]+(?=[A-Z][a-z]|[0-9]|$)|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g);
  if (!parts || parts.join("") !== run) return false;
  const letters = parts.filter(p => !/^[0-9]+$/.test(p));
  if (letters.length < 2 || parts.length - letters.length > 1) return false;
  if (!parts.every(p => CAMEL_PART.test(p) && (/^[A-Z0-9]+$/.test(p) || /[aeiouy]/i.test(p)))) return false;
  const shortNoise = letters.filter(p => p.length < 3 && !SHORT_WORDS.has(p.toLowerCase())).length;
  return shortNoise <= Math.max(1, Math.floor(letters.length / 3));
}

// Two-letter English words, which read as words in an identifier, not as the
// short noise a random key splits into. A tsconfig option
// (`noFallthroughCasesInSwitch`: `no` and `In`) held a firebase deploy as
// carrying a key (2026-11-30). Measured on 300k random 24-48 character keys
// per alphabet, the keys this newly clears: letters only 59 (the CamelCase
// rule already cleared 773), letters and digits 3.
const SHORT_WORDS = new Set(["no", "in", "of", "to", "on", "by", "is", "at", "as", "or", "if", "up", "do", "be", "an", "it", "go", "so", "my", "we", "me", "us"]);

// A name made of words with a short code in it: `Johnson-Health-Tech-
// Maternity-and-Paternity-Leave-BNFT23_E304972_N1` (a Glassdoor page),
// `VitaminB6-HealthProfessional` (an NIH fact sheet), a resume's file name
// with an id in front. Each shape rule above covers one costume; a page or file
// name mixes them, and 4 of the 7 URLs this machine's chats sent in 30 days
// that the scan flagged were names like these (2026-11-22). The rule: split on
// separators, case and digits; at least two pronounceable words of five
// letters or more; words make up at least 80% of the letters; and what is left
// besides numbers (an acronym, a code) is six characters at most, too short to
// hide a key. Measured on 300k random 24-48 character keys per alphabet that
// the scan flags, the keys this clears: base64url 2, letters and digits 1,
// letters 3, letters with one hyphen 2, letters and digits with two
// underscores 0. A 22-character random id with a size suffix
// (`o29oBjZuSK3eaHYKvyDGHF-625-80`) is still flagged: it is key-sized.
const NAME_PIECE = /[A-Z]{2,}(?=[A-Z][a-z]|[0-9]|$)|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g;
function isSayableWord(p: string): boolean {
  if (p.length < 3 || !/^[A-Z]?[a-z]+$/.test(p)) return false;
  const w = p.toLowerCase();
  const vowels = (w.match(/[aeiouy]/g) ?? []).length;
  return vowels / w.length >= 0.25 && /[aeiou]/.test(w) && !/[^aeiouy]{4}/.test(w) && !/[aeiouy]{3}/.test(w);
}
/** Exported for its measurement test (secret-scanner.test.ts). */
export function isNameWithCode(run: string): boolean {
  const pieces = run.split(/[-_./]/).filter(Boolean).flatMap((p) => p.match(NAME_PIECE) ?? [p]);
  if (pieces.join("") !== run.replace(/[-_./]/g, "")) return false;
  const words = pieces.filter(isSayableWord);
  if (words.filter((w) => w.length >= 5).length < 2) return false;
  const length = (ps: string[]) => ps.reduce((n, p) => n + p.length, 0);
  const letters = pieces.filter((p) => !/^[0-9]+$/.test(p));
  const leftover = letters.filter((p) => !isSayableWord(p));
  return length(words) >= 0.8 * length(letters) && length(leftover) <= 6;
}

/** Least share of steps that change kind in a key's body: random ones change at
 *  about 6 of 10, names at 1 to 3. */
const LEAST_CHANGES = 0.3;
const SLUG_PART = /^(?:[A-Z]?[a-z]+|[A-Z]+)?\d{0,3}$/;

/**
 * Is the body of a would-be key nothing but words, a name somebody wrote (`gsk_`
 * and 52 letters of a function's)? The one thing asked of a body that has its
 * vendor's prefix, length and alphabet. No key is lost to it: letters of one
 * case, or at most three digits and three words or more for nearly all the rest,
 * is what a random body of 24 characters is once in 60,000 and a longer one less
 * (measured on two million of each). Words with a digit here and there, and
 * a digest in hex, stay taken for keys.
 */
export function isWrittenName(body: string): boolean {
  if (/^(?:[a-z_-]+|[A-Z_-]+)$/.test(body)) return true;
  if ((body.match(/\d/g)?.length ?? 0) > 3) return false;
  const pieces = body.split(/[-_]+/).flatMap((part) => part.match(NAME_PIECE) ?? []).filter((p) => !/\d/.test(p));
  const words = pieces.filter((p) => isSayableWord(p.toLowerCase()));
  const lettersOf = (some: readonly string[]) => some.reduce((n, p) => n + p.length, 0);
  const letters = lettersOf(pieces);
  return (words.length >= 3 || pieces.length === 1) && letters >= 3.5 * pieces.length && lettersOf(words) >= 0.87 * letters && lettersOf(words.filter((p) => p.length >= 5)) >= 0.55 * letters;
}

/**
 * Does a body read as a name, where its length is not the vendor's usual one?
 * The body alone: the capitals of `GOCSPX-` say nothing.
 */
export function readsAsWords(body: string): boolean {
  const parts = body.split(/[-_]+/).filter(Boolean);
  return isNameWithCode(body) || kindChanges(body) < LEAST_CHANGES || (parts.length >= 5 && parts.every((p) => SLUG_PART.test(p)));
}

function isExcludedBase64(run: string): boolean {
  // UUIDs contain `-`, so they surface in the base64-ish run; exclude them.
  if (UUID_RE.test(run)) return true;
  if (isSlug(run)) return true;
  if (isCamelIdentifier(run)) return true;
  if (isNameWithCode(run)) return true;
  // Require MIXED CASE. A secret drawn from the base64(url) alphabet (62+
  // symbols) almost always contains both an uppercase and a lowercase letter —
  // across 5k random 40/48-char tokens, every one did. Lowercase-only-
  // alphanumeric runs are the dominant benign-ID shape (macOS temp-dir names
  // like `4xyfdz795ms8x8dqkyzhhnf40000gn`, nanoids, hash-ish ids) and sit just
  // over the entropy floor, so they were the residual FP source. Excluding them
  // accepts the FN of an all-lowercase secret — a worthwhile trade for not
  // blocking egress on every opaque lowercase id.
  if (!(/[a-z]/.test(run) && /[A-Z]/.test(run))) return true;
  // base64-of-prose: if the run is valid base64 and decodes to mostly-printable
  // text, it's encoded natural-language content, not a secret. See header.
  const normalized = run.replace(/-/g, "+").replace(/_/g, "/");
  const unpadded = normalized.replace(/=+$/, "");
  if (/^[A-Za-z0-9+/]+$/.test(unpadded)) {
    try {
      const buf = Buffer.from(normalized, "base64");
      if (buf.length > 0 && buf.toString("base64").replace(/=+$/, "") === unpadded) {
        if (printableRatio(buf) >= PRINTABLE_TEXT_RATIO) return true;
      }
    } catch {
      // Not decodable as base64 — fall through; treat as a candidate.
    }
  }
  return false;
}

/**
 * Is this one value random key material. For a value already known to stand
 * alone (an assignment's in a credential file, a URL's user), so its bounds are
 * certain and the floor is lower than a scan of running text can afford; every
 * benign shape above is still no.
 */
export function looksRandom(value: string): boolean {
  if (value.length < 16 || value.length > 4096 || !/^[A-Za-z0-9+/_.~=-]+$/.test(value)) return false;
  if (/^[0-9a-fA-F]+$/.test(value)) return value.length >= MIN_HEX_LEN && !isExcludedHex(value) && shannonEntropy(value) >= MIN_HEX_ENTROPY;
  return /\d/.test(value) && !isExcludedBase64(value) && shannonEntropy(value) >= Math.min(MIN_BASE64_ENTROPY, 0.8 * Math.log2(value.length));
}

/**
 * {@link looksRandom}, or key material in an alphabet a scan of running text
 * must leave alone: hex of a hash's length, base32, a lower-case id, a UUID.
 * Only for hiding a value of a credential file in the output that shows it.
 * It proves nothing: a sheet's id is as random as a key.
 */
export function looksLikeKeyMaterial(value: string): boolean {
  if (value.length < 16 || value.length > 4096) return false;
  if (looksRandom(value) || UUID_RE.test(value)) return true;
  if (/^[A-Z2-7]+=*$/.test(value)) return (value.match(/\d/g)?.length ?? 0) >= 2;
  if (!/^[A-Za-z0-9+/_=-]+$/.test(value) || isSlug(value) || isCamelIdentifier(value) || isNameWithCode(value)) return false;
  const digits = value.match(/\d/g)?.length ?? 0;
  if (/^[A-Za-z]+$/.test(value)) return kindChanges(value) >= 0.38;
  return digits >= 4 && digits < value.length && new Set(value).size >= 8 && kindChanges(value) >= 0.2;
}

// ── Public keys are not secrets ──────────────────────────────────────────────
// A public key is key material by every entropy measure — random-looking
// bytes, mixed case, decodes to binary — and it is made to be published: a
// DKIM record's `p=` value is an RSA public key that MUST go into a DNS TXT
// field. The outbound scan refused exactly that fill on 2026-09-28 ("High-
// Entropy Token", six retries). The distinction is the key's DER shape:
// a SubjectPublicKeyInfo is SEQUENCE { SEQUENCE { OID algorithm, … }, BIT
// STRING key } — every X.509 public key (RSA, EC, Ed25519) has that outer
// shape, and no private-key encoding does: PKCS#8 PrivateKeyInfo and PKCS#1
// RSAPrivateKey both open SEQUENCE { INTEGER version, … }. Spans that decode to
// an SPKI, and PEM "PUBLIC KEY" blocks, are exempt from the entropy passes;
// private keys stay caught by the catalog (PEM) and by these passes (bare DER).

const PEM_PUBLIC_KEY_RE = /-----BEGIN (?:RSA |EC )?PUBLIC KEY-----[\s\S]*?-----END (?:RSA |EC )?PUBLIC KEY-----/g;

function derLength(buf: Buffer, at: number): { len: number; next: number } | null {
  const first = buf[at];
  if (first === undefined) return null;
  if (first < 0x80) return { len: first, next: at + 1 };
  const octets = first & 0x7f;
  if (octets === 0 || octets > 4 || at + 1 + octets > buf.length) return null;
  let len = 0;
  for (let i = 0; i < octets; i++) len = len * 256 + buf[at + 1 + i];
  return { len, next: at + 1 + octets };
}

function isSubjectPublicKeyInfo(buf: Buffer): boolean {
  if (buf[0] !== 0x30) return false;
  const outer = derLength(buf, 1);
  if (!outer || outer.next + outer.len !== buf.length) return false;
  if (buf[outer.next] !== 0x30) return false;
  const alg = derLength(buf, outer.next + 1);
  if (!alg || buf[alg.next] !== 0x06) return false;
  return buf[alg.next + alg.len] === 0x03;
}

function publicKeySpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  PEM_PUBLIC_KEY_RE.lastIndex = 0;
  for (const m of text.matchAll(PEM_PUBLIC_KEY_RE)) spans.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  for (const { run: blob, index } of paddedClassRuns(text, isStdBase64Char, 40)) {
    if (isSubjectPublicKeyInfo(Buffer.from(blob, "base64"))) spans.push([index, index + blob.length]);
  }
  return spans;
}

/** Does [start, end) overlap one of `spans` (ascending, disjoint)? */
function overlapsSorted(spans: readonly EntropyMatch[], start: number, end: number): boolean {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].endIndex <= start) lo = mid + 1;
    else hi = mid;
  }
  return lo < spans.length && spans[lo].startIndex < end;
}

/**
 * Find high-entropy runs that look like raw key material and aren't a known
 * benign shape. Additive and conservative — see the file header for the
 * FP/FN reasoning. Spans are real offsets into `text`, and never overlap each
 * other: a base64 run containing a reported hex run is the same token.
 */
export function detectHighEntropyTokens(text: string): EntropyMatch[] {
  const out: EntropyMatch[] = [];
  // Made to be published (a public key, a content digest) or not key material
  // at all (a file in base64).
  const exempt = [...publicKeySpans(text), ...integrityDigestSpans(text), ...encodedFileSpans(text)];
  const isExempt = (start: number, end: number) => exempt.some(([s, e]) => start < e && s < end);

  for (const { run, index } of hexWordRuns(text, HEX_RUN_MIN)) {
    if (run.length < MIN_HEX_LEN) continue;
    if (isExcludedHex(run)) continue;
    if (shannonEntropy(run) < MIN_HEX_ENTROPY) continue;
    if (isExempt(index, index + run.length)) continue;
    out.push({ startIndex: index, endIndex: index + run.length, value: run });
  }

  const hexHits = out.slice();
  for (const { run, index } of paddedClassRuns(text, isUrlBase64Char, BASE64_RUN_MIN)) {
    if (run.length < MIN_BASE64_LEN) continue;
    if (overlapsSorted(hexHits, index, index + run.length)) continue;
    // A pure-hex run is already considered by the hex pass with its own
    // (stricter-length, lower-entropy) rules; don't double-count it here.
    if (/^[0-9a-fA-F]+$/.test(run)) continue;
    if (isExcludedBase64(run)) continue;
    if (shannonEntropy(run) < MIN_BASE64_ENTROPY) continue;
    if (isExempt(index, index + run.length)) continue;
    out.push({ startIndex: index, endIndex: index + run.length, value: run });
  }

  return out;
}

// ── Credential pattern catalog ──
// Single source of truth for "what counts as a credential" across the codebase.
// Who reads it: evidence-readers.test.ts.
//
// Add new credential shapes to CREDENTIAL_PATTERNS, not in the call sites, and
// say what a match rests on (`evidence`): a vendor's confirmed format, or a
// guess. What only looks like a credential is masked in error text and logs
// alone (error-text-mask.ts).

import { isWrittenName, looksRandom, readsAsWords } from "./entropy-detector.js";
import { hasSecretEffect, type SecretEvidence } from "./evidence.js";
import { isCodeForCredential, isDocumentedSignIn, isFiller, isStandInValue, type MatchInContext } from "./names-not-values.js";
import { jwtRole } from "./public-values.js";
import { hasRandomTexture } from "./random-texture.js";
import type { InsideWord } from "./inside-word.js";
import { blockSearch, forAnyLength, jwtSearch, type FindNext } from "./token-search.js";

/**
 * Env-var NAME prefixes that indicate the value is credential-bearing.
 * Used to filter the env passed to user hook commands.
 *
 * Pattern combines:
 *   - known provider/vendor prefixes (ANTHROPIC_*, OPENAI_*, etc.)
 *   - a generic suffix matcher catching anything ending in _KEY/_TOKEN/_SECRET/_PASS/_PASSWORD.
 */
export const CREDENTIAL_ENV_PREFIXES: RegExp =
  /^(ANTHROPIC_|OPENAI_|XAI_|CEREBRAS_|GROQ_|MISTRAL_|VOYAGE_|GOOGLE_|GEMINI_|AZURE_|HF_|HUGGINGFACE_|GH_|GITHUB_|GITLAB_|SLACK_|DISCORD_|BRAVE_|NOTION_|LINEAR_|VERCEL_|STRIPE_|SUPABASE_|AWS_|NPM_|SMTP_|IMAP_|DEEPSEEK_|MOONSHOT_|DASHSCOPE_|VOICE_TOOLS_|CUSTOM_).*|.*_(KEY|TOKEN|SECRET|PASS|PASSWORD)$/i;

/**
 * A single credential shape. `type` is a coarse category and `name` a
 * human label — both surface in scanner results (security/secret-scanner.ts
 * SecretMatch) so consumers like exfil-scan and the http egress guard can
 * report WHICH credential leaked. `regex` captures the secret in group 1
 * where feasible (so callers can mask just the credential and preserve
 * surrounding context); patterns without a capture group match the whole
 * secret (e.g. PEM blocks).
 */
export interface CredentialPattern {
  type: string;
  name: string;
  regex: RegExp;
  /** What `regex` finds, in time linear in the text (token-search.ts), where
   *  the regex would read a run again from every start in it. */
  find?: FindNext;
  /** `regex` up to its open tail, the rest of the word an address stands in
   *  (`openTailed`). What is masked or a stand-in is passed over by this much:
   *  with the tail, a line of masked addresses was read to its end from each. */
  head?: RegExp;
  /** That tail, sticky: read on from the head only when the match is reported. */
  tail?: RegExp;
  /** The entry as decoded bytes are searched: it may start inside a word. */
  loose?: true;
  /** How it is known in the middle of a word, where `regex` asks for a break, or why
   *  it can't be: every entry says (inside-word.ts). */
  insideWord: InsideWord;
  /** A match its rules drop may hold the start of another, which is looked for from
   *  its second letter on. Only for a shape with a longest length. */
  overlaps?: true;
  /** What a match rests on (evidence.ts). `exact` and `format` are a vendor's
   *  confirmed structure, and name who confirms it; every other is a guess. A
   *  `marker` says a credential is near and carries none of its bytes (a key
   *  block's first line): it counts, and is neither hidden in a result nor
   *  registered. */
  evidence: Extract<SecretEvidence, "exact" | "format" | "prefix" | "marker" | "connection" | "label">;
  /** Who says the structure is so. */
  source?: string;
  /** Ordinary strings an exact entry takes for a key, since nothing in the
   *  structure tells them apart: what it costs (credential-corpus.test.ts). */
  alsoTakes?: string;
  /** What the body has to be, where words could fill the format as well. */
  accept?: (value: string) => boolean;
  /** In a `prefix` entry, which takes whatever follows the vendor's prefix: the
   *  structure a real key has. A match with it rests on the `format`. */
  confirmed?: { is: (value: string) => boolean; source: string };
  /** A whole block, whose first line is an entry of its own. As a pattern it is
   *  quadratic, so `redact` replaces it another way. */
  block?: true;
  /** Text that stands in every match: `redact` does not search a text without
   *  it. */
  holds?: string;
  /** The value is code naming where the credential lives, not the credential.
   *  Every scan of the catalog drops such a match (`catalogMatches`). */
  namesNotValue?: (match: MatchInContext) => boolean;
  /** In a pattern with no capture group, the part of the match that is the
   *  secret (group 1). The match is more than that: an address, with its host. */
  secretPart?: RegExp;
  /** Any value after a credential's label: some are a count or a word about the
   *  credential, which only the caller's own reading of the value can tell. */
  anyValue?: true;
  /**
   * The value is a stand-in for the credential (`demo-api-key`): a scan for
   * credentials does not report it, so nobody is asked about it. Redaction
   * still masks it. The two differ on purpose: masking a placeholder costs
   * nothing, and a rule that reads a real passphrase as a stand-in must not
   * be the reason it reaches the model unmasked.
   */
  standIn?: (match: MatchInContext) => boolean;
}

/** What a match of `pattern` rests on: with the `value` it took, whether that
 *  has the structure its vendor's keys have. */
export function patternEvidence(pattern: Pick<CredentialPattern, "evidence" | "confirmed">, value?: string): CredentialPattern["evidence"] {
  return value !== undefined && pattern.confirmed?.is(value) ? "format" : pattern.evidence;
}

/** Is it one vendor's key, by its format or by its prefix alone? */
export function isVendorsKey(evidence: SecretEvidence): boolean {
  return evidence === "exact" || evidence === "format" || evidence === "prefix";
}

const CONTEXT_CHARS = 160;
const NAME_BEFORE = /(?<![\w.$-])([\w.$-]+)\]?["'`]?[ \t]{0,8}[:=][ \t]{0,8}["'`]?$/;

/** The line around a match, read only when a rule asks: a long text has thousands
 *  of labels. A class, since an object literal's getters are defined anew for
 *  every match, which took longer than judging it. */
class LineAround implements MatchInContext {
  constructor(readonly whole: string, readonly value: string, private readonly text: string, private readonly start: number) {}
  get before(): string { const near = this.text.slice(Math.max(0, this.start - CONTEXT_CHARS), this.start); return near.slice(near.lastIndexOf("\n") + 1); }
  get name(): string { return NAME_BEFORE.exec(this.before)?.[1] ?? ""; }
  get after(): string { const end = this.start + this.value.length; return this.text.slice(end, end + 80).split("\n")[0]; }
}

/** The match with the line around it, for the rules of its entry. */
function inContext(pattern: Pick<CredentialPattern, "secretPart">, match: RegExpExecArray | readonly string[], at: number, text: string): MatchInContext {
  const whole = match[0];
  const part = match[1] ? null : pattern.secretPart?.exec(whole);
  const value = match[1] || part?.[1] || whole;
  // The value is the tail of what names it: its last occurrence is its place.
  const start = at + (part ? part.index + part[0].lastIndexOf(value) : whole.lastIndexOf(value));
  return new LineAround(whole, value, text, start);
}

/** The next match of the entry's shape, from where its regex stands. One with a
 *  `head` is the head alone until `withTail`. */
function nextMatch({ regex, find, head, loose }: Pick<CredentialPattern, "regex" | "find" | "head" | "loose">, text: string): RegExpExecArray | null {
  if (!find && !head) return regex.exec(text);
  if (head) head.lastIndex = regex.lastIndex;
  const match = head ? head.exec(text) : find!(text, regex.lastIndex, loose === true);
  regex.lastIndex = match ? match.index + match[0].length : 0;
  return match;
}

/** The match with its tail, and the search standing behind it. */
function withTail({ regex, tail }: Pick<CredentialPattern, "regex" | "tail">, match: RegExpExecArray, text: string): RegExpExecArray {
  if (!tail) return match;
  tail.lastIndex = regex.lastIndex;
  match[0] += tail.exec(text)![0];
  regex.lastIndex = match.index + match[0].length;
  return match;
}

/**
 * Every match of `pattern` in `text` that is a credential: the regex's matches
 * minus those its own rules drop. Every scan of the catalog reads through
 * this, so the rules are the same for the raw text, its normalized view and its
 * decoded views.
 */
export function* catalogMatches(pattern: Pick<CredentialPattern, "evidence" | "regex" | "find" | "head" | "tail" | "loose" | "accept" | "namesNotValue" | "standIn" | "secretPart" | "overlaps">, text: string): Generator<RegExpExecArray> {
  pattern.regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = nextMatch(pattern, text)) !== null) {
    const masked = maskedUpTo(pattern, match);
    if (masked !== null) {
      // What follows the mask in the match may be a second address with a real one.
      pattern.regex.lastIndex = match.index + masked;
      continue;
    }
    const taken = match[1] || match[0];
    if ((pattern.accept && !pattern.accept(taken)) || (isVendorsKey(pattern.evidence) && isFiller(taken))) continue;
    if (pattern.namesNotValue || pattern.standIn) {
      const context = inContext(pattern, match, match.index, text);
      if (pattern.namesNotValue?.(context) || pattern.standIn?.(context)) {
        // As after a mask: a real address may stand right behind a documented one.
        if (pattern.secretPart) pattern.regex.lastIndex = match.index + match[0].indexOf("@") + 1;
        else if (pattern.overlaps) pattern.regex.lastIndex = match.index + 1;
        continue;
      }
    }
    yield withTail(pattern, match, text);
  }
}

// ── A mask is not a secret ──
// This app's own marks for a value it hid. An address whose password was masked
// (`postgresql://app:<set>@db/shop`) still has the shape of one with a
// password: it was hidden a second time, host and all, and the masked address
// was registered, so a README holding that text read as redacted and could not
// be sent (review of 2026-12-25).

/** What stands where a dotenv file's value was. */
export const ENV_VALUE_MASK = "<set>";
const MASKS = /^(?:<set>|[^*]{0,4}\*{4}|\[redacted-secret:[A-Za-z -]{1,40}\]?|.{0,4}(?:\.\.\.)?\[REDACTED\])$/;

/** How far into the match its secret part ends, when that part is a mask; null
 *  when it is not one. */
function maskedUpTo(pattern: Pick<CredentialPattern, "secretPart">, match: RegExpExecArray | readonly string[]): number | null {
  const part = match[1] || pattern.secretPart?.exec(match[0])?.[1];
  if (!part || !MASKS.test(part)) return null;
  return match[0].indexOf(part) + part.length;
}

/**
 * The credential KEY NAMES that make `<key>: <value>` a credential assignment.
 *
 * Exported as ONE list because two copies of this rule drifted: the redaction
 * catalog below listed authorization / access_key / private_key and the
 * threat-SCORING classifier (threat/classification.ts) did not. So a raw
 * `AWS_SECRET_ACCESS_KEY=…` was hidden from the model by redaction but never
 * scored — masked, yet never raising the alarm the scoring exists for. Both sides
 * now build their pattern from this string.
 *
 * Only the KEY list is shared. The two sides deliberately keep different minimum
 * VALUE lengths (redaction 12, scoring 8) and only scoring applies a
 * live-vs-declaration guard: over-masking is free, over-alarming costs the
 * session its network. See threat/classification.ts for that asymmetry.
 *
 * A pagination cursor is not a credential: `pageToken`, `NextToken`,
 * `$skiptoken`, `continuationToken` name an opaque position the API handed out
 * to be sent back, and treating them as secrets masked Google, AWS and Graph
 * pagination out of every response and refused the next-page request.
 */
const CURSOR_QUALIFIERS = "page|next|prev|previous|continuation|skip|delta|sync|resume|cursor|pagination";

/** One regex source per credential key name; CREDENTIAL_KEY_NAMES joins them. */
export const CREDENTIAL_KEY_TERMS: readonly string[] = [
  "api[_-]?key", "access[_-]?key", "private[_-]?key", "secret(?:[_-]?key)?", "password", "passwd", "pwd", "passphrase",
  "authorization", "credential", "credentials",
  // A cookie header IS the login session (connect.sid, sessionid): it went to
  // the model unmasked once masking stopped keying on how a value looks.
  "cookie",
  `(?<!(?:${CURSOR_QUALIFIERS})[_-]?)token`,
];

export const CREDENTIAL_KEY_NAMES = CREDENTIAL_KEY_TERMS.join("|");

const CREDENTIAL_NAME_RE = new RegExp(`(?:${CREDENTIAL_KEY_NAMES})$`, "i");

/**
 * Whether a field's name (a JSON key, a form field's label) says its value is
 * a credential: the name ENDS in a credential key name (access_token,
 * client_secret, apiKey, "Auth Token"). What the value looks like plays no part:
 * a random-looking value under `id` or `Account SID` is an identifier, and an
 * ordinary-looking one under `password` is still a password.
 */
export function namesCredential(name: string): boolean {
  const words = name.trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return CREDENTIAL_NAME_RE.test(words);
}

/** For `confirmed`, of a value with its vendor's length and alphabet: what
 *  follows the prefix is not a name written in words. */
const notWritten = (prefixLength: number) => (value: string): boolean => !isWrittenName(value.slice(prefixLength));
/** For `accept`: the same for a body of one of the vendor's own `lengths`. At any
 *  other length the entry takes, a body must look random, or read as no name. */
const isKeyBody = (prefixLength: number, ...lengths: number[]) => (value: string): boolean => {
  const body = value.slice(prefixLength);
  return hasRandomTexture(value) || (lengths.includes(body.length) ? !isWrittenName(body) : !readsAsWords(body));
};

/** What stands in the middle of OpenAI's keys: its name in base64. */
const isMarked = (value: string): boolean => value.includes("T3BlbkFJ");
const GITHUB_FORMAT: NonNullable<CredentialPattern["confirmed"]> = {
  is: (v) => v.length === 40 && notWritten(4)(v),
  source: "vendor pages: GitHub, about authentication (prefix) and the token formats post (30 base62 characters and a 6-character checksum)",
};
/** A hash's characters, and not one letter repeated. */
const isMixedHex = (value: string): boolean => new Set(value.slice(4)).size >= 8;
const PEM_BEGIN = /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/g;
const PEM_END = /-----END\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/g;
const DATABASE_URL = "Database Connection String";
const DATABASE_SCHEME = "(?:mongodb|postgres(?:ql)?|mysql|mariadb|rediss?)(?:\\+[a-z]{1,8})?:\\/\\/";
/** What an address's last word runs into and would hide from the search: the
 *  scheme of the next address (`…@h1,https:` before `//user:password@h2`), or a
 *  label whose value stands behind a space or a quote (`…@h1,token: …`). The
 *  match takes that secret in too; ending before it, it left it in sight. */
const LABEL = `(?:${CREDENTIAL_KEY_NAMES})`;
/** The same for a labelled value that ends in another label: `cookie=…;token: …`. */
const VALUE_BEHIND = `(?:(?<=${LABEL}[:=])[ \\t]+["']?[^\\s"',]{8,})*`;
const RUNS_ON = `(?:(?<=:)\\/\\/[^\\s:@/"']+:[^\\s@/"']+@[^\\s/"']+|(?:(?<=${LABEL}[:=])[ \\t]*|(?<=${LABEL})[ \\t]+[:=][ \\t]*)["']?[^\\s"']{8,})*`;
const openTailed = (scheme: string, rest: string): Pick<CredentialPattern, "regex" | "head" | "tail"> =>
  ({ head: new RegExp(scheme, "gi"), tail: new RegExp(rest + RUNS_ON, "iy"), regex: new RegExp(scheme + rest + RUNS_ON, "gi") });
/** To the end of the word: a database's address goes on with its name and options. */
const REST_OF_WORD = "[^\\s\"']*";
const USERINFO_PASSWORD = /:\/\/[^\s"'@:]{0,128}:([^\s"'@]{1,256})@/;
const PASSWORD_LABEL = /^(?:password|passwd|pwd|passphrase)/i;

/** Digits, with the separators a count is written with. */
export function isPlainNumber(value: unknown): boolean {
  return typeof value === "string" && /^\d[\d.,_%]*$/.test(value);
}

/**
 * The structured catalog — union of every credential shape recognized
 * across the codebase. Source of truth for both the inline-value redactor
 * (CREDENTIAL_KEY_PATTERNS, below) and the position-aware scanner.
 */
export const CREDENTIAL_PATTERNS: readonly CredentialPattern[] = ([
  // ── Exact formats ──
  // Masked in a file being read too (evidence.ts), where a wrong mask breaks the
  // edit that follows, so only what ordinary text, a file name or a base64 blob
  // cannot be. Every one stands on its own: not the end of a word (`task-`,
  // `fork_`), nor a stretch of a longer run, which is what a blob is. When in
  // doubt the text is left alone (one in the middle of a word is known by
  // `insideWord`, for all else that asks). First, so that a key which also fits a looser
  // entry below is named and judged by this one.
  //
  // A prefix, a length and an alphabet decide, whatever the body's texture: a key
  // rejected here is shown. Only a body that is nothing but words is left alone
  // (isWrittenName), which no key is. What that lets in, `alsoTakes` says.
  // `source` says what each length rests on. "Noted" is a scanner's rule that was
  // written down with the entry and not read again since.
  { type: "api_key", name: "OpenAI Scoped Key", insideWord: { shape: /sk-(?:proj|svcacct|admin)-[\w-]{40,400}/g, endsWords: { unless: (v) => isMarked(v) || hasRandomTexture(v) } }, evidence: "exact", regex: /(?<![A-Za-z0-9])sk-(?:proj|svcacct|admin)-[\w-]{40,}/g, accept: (v) => isMarked(v) || !isWrittenName(v.slice(v.indexOf("-", 3) + 1)), source: "gitleaks (74 or 58 characters each side of T3BlbkFJ); without that marker the length is assumed", alsoTakes: "a slug with more than three digits in it, a digest or a UUID after `sk-proj-`" },
  { type: "api_key", name: "OpenRouter Key", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![A-Za-z0-9])sk-or-v1-[0-9a-f]{64}(?![\w-])/g, source: "vendor page: OpenRouter, authentication (prefix and 64 lowercase hex)", alsoTakes: "a SHA-256 in hex after the prefix" },
  { type: "api_key", name: "xAI API Key", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])xai-\w{80}(?![\w-])/g, accept: isKeyBody(4, 80), source: "trufflehog, noted (prefix and 80 characters); no vendor page gives it", alsoTakes: "words run together with more than three digits among them, text in base64, a digest in hex" },
  { type: "api_key", name: "Google API Key", evidence: "exact", insideWord: { shape: "its own", blobOf: (v) => (v.startsWith("AIzaSy") ? null : { letters: /[\w+/-]/, most: 16 }) }, regex: /(?<![\w+/-])AIza[\w-]{35}(?![\w-])/g, accept: isKeyBody(4, 35), source: "vendor page: Google Cloud, API keys (an example of 39 characters); gitleaks (the same length)", alsoTakes: "words run together with more than three digits among them, text in base64, a digest in hex" },
  // Kept here though nobody confirms it: a vendor's silence is no reason to show its key.
  { type: "api_key", name: "Cerebras Key", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])csk-[a-z0-9]{40,64}(?![\w-])/g, accept: (v) => (v.match(/\d/g)?.length ?? 0) >= 3 || notWritten(4)(v), source: "assumed (prefix, alphabet and length); no vendor page or scanner's rule gives it", alsoTakes: "words in lower case and a year, a digest in hex" },
  { type: "api_key", name: "Groq Key", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])gsk_[A-Za-z0-9]{52}(?![\w-])/g, accept: isKeyBody(4, 52), source: "trufflehog, noted (prefix and 52 characters); no vendor page read gives it", alsoTakes: "words run together with more than three digits among them, text in base64, a digest in hex" },
  // Letters only, and words are letters: few capitals make it a name.
  { type: "api_key", name: "Hugging Face Token", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])hf_[A-Za-z]{34}(?![\w-])/g, accept: (v) => (v.match(/[A-Z]/g)?.length ?? 0) >= 9 && (v.match(/[a-z]/g)?.length ?? 0) >= 9 || notWritten(3)(v), source: "vendor page: Hugging Face, user access tokens (prefix); gitleaks (34 letters)", alsoTakes: "34 letters of CamelCase thick with acronyms" },
  { type: "api_key", name: "Perplexity Key", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])pplx-[A-Za-z0-9]{48}(?![\w-])/g, accept: isKeyBody(5, 48), source: "gitleaks (prefix and 48 characters)", alsoTakes: "words run together with more than three digits among them, text in base64, a digest in hex" },
  { type: "api_key", name: "NVIDIA Key", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])nvapi-[\w-]{64}(?![\w-])/g, accept: isKeyBody(6, 64), source: "trufflehog, noted (prefix and 64 characters)", alsoTakes: "words run together with more than three digits among them, text in base64, a digest in hex" },
  { type: "api_key", name: "ElevenLabs Key", evidence: "exact", insideWord: { shape: "its own", endsWords: { unless: () => false } }, regex: /(?<![\w-])sk_[a-f0-9]{48}(?![\w-])/g, source: "trufflehog, noted (prefix and 48 hex)", alsoTakes: "a SHA-384 in hex, cut to its half, after `sk_`" },
  { type: "api_key", name: "Google OAuth Client Secret", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])GOCSPX-[\w-]{20,28}(?![\w-])/g, accept: isKeyBody(7, 28), source: "keyhog, noted (prefix); the length, 28 as a rule, is assumed", alsoTakes: "words run together with more than three digits among them, text in base64, a digest in hex" },
  // The app's id starts with A, a number follows, and the secret is one run.
  { type: "comm", name: "Slack App Token", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])xapp-\d-A[A-Z0-9]{7,14}-\d{9,16}-[a-z0-9]{40,128}(?![\w-])/g, source: "vendor page: Slack, tokens (prefix); gitleaks (the parts); how long each is, is assumed", alsoTakes: "a build's name of the same three parts" },
  { type: "api_key", name: "Stripe Restricted Key", evidence: "exact", insideWord: { shape: "its own", endsWords: { unless: hasRandomTexture } }, regex: /(?<![\w-])rk_(?:live|test|prod)_[A-Za-z0-9]{20,247}(?![\w-])/g, accept: isKeyBody(8, 24, 99), source: "vendor page: Stripe, API keys (prefix); gitleaks (the alphabet); the shortest length is that of `sk_live_`, assumed", alsoTakes: "words run together with more than three digits among them, text in base64, a digest in hex" },
  { type: "api_key", name: "Stripe Webhook Secret", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])whsec_[A-Za-z0-9]{32,64}(?![\w-])/g, accept: isKeyBody(6, 32), source: "keyhog, noted (prefix); the length, 32 as a rule, is assumed", alsoTakes: "words run together with more than three digits among them, text in base64, a digest in hex" },
  { type: "cloud", name: "AWS Temporary Key", evidence: "exact", insideWord: { shape: "its own", blobOf: (v) => (/\d/.test(v) ? { letters: /[A-Z2-7]/, most: 16 } : { letters: /[\w+/-]/, most: 0 }) }, regex: /(?<![\w+/-])ASIA[A-Z2-7]{16}(?![\w+/-])/g, accept: (v) => /\d/.test(v) || !v.startsWith("ASIAPACIFIC"), source: "vendor page: AWS, IAM identifiers (prefix); gitleaks (20 characters of base32)", alsoTakes: "any sixteen capitals after ASIA but those that go on as PACIFIC: a company's name, a product's code" },
  // It bypasses every row's access rule: a JWT like the public anon key beside
  // it, told apart only by the role it claims. No other JWT is exact: one in a
  // file is often public.
  { type: "api_key", name: "Supabase Service Key", evidence: "exact", insideWord: { shape: "its own" }, regex: /(?<![\w-])eyJ[\w-]{8,2000}\.eyJ[\w-]{8,8000}\.[\w-]{8,2000}/g, find: jwtSearch({ header: [8, 2000], payload: [8, 8000], signature: [8, 2000], jsonPayload: true, standsAlone: true, captured: false }), accept: (v) => jwtRole(v) === "service_role", source: "vendor page: Supabase, API keys (a JWT that claims the role)", alsoTakes: "a token somebody made up that claims the role" },

  // ── Provider / vendor API keys ──
  { type: "api_key", name: "Anthropic API Key", evidence: "prefix", insideWord: { shape: /sk-ant-(?:api|admin|oat|ort|sid)\d\d-[\w-]{20,400}/g }, regex: /\b(sk-ant-[a-zA-Z0-9_-]{20,})/g, confirmed: { is: (v) => /^sk-ant-(?:api|admin|oat|ort|sid)\d\d-[\w-]{80,}$/.test(v), source: "vendor page: Claude Admin API (`sk-ant-admin`); gitleaks (`api03` and `admin01`, 95 characters)" } },
  // OpenAI project/service/admin keys: a typed prefix then a CONTIGUOUS base62
  // body. The generic "OpenAI API Key" shape below stops at the `-` after
  // `proj`/`svcacct`/`admin`, so these scoped keys need their own entry. The
  // contiguous body (no inner `-`/`_`) keeps a hyphenated product slug like
  // `sk-supplement-formula-2026` from false-positiving. Listed BEFORE the
  // generic shape so the more-specific name wins in firstMatchName ordering.
  { type: "api_key", name: "OpenAI Scoped Key", evidence: "prefix", insideWord: { shape: /sk-(?:proj|svcacct|admin)-[A-Za-z0-9]{20,400}/g, is: (v) => !isWrittenName(v.slice(v.indexOf("-", 3) + 1)), endsWords: { unless: hasRandomTexture } }, regex: /\b(sk-(?:proj|svcacct|admin)-[A-Za-z0-9]{20,})/g },
  { type: "api_key", name: "OpenAI API Key", evidence: "prefix", insideWord: { shape: /sk-[A-Za-z0-9]{20,400}/g, is: notWritten(3), endsWords: { unless: isMarked }, blobOf: (v) => (isMarked(v) ? null : { letters: /[\w-]/, most: 64 }) }, regex: /\b(sk-[a-zA-Z0-9]{20,})/g },
  { type: "api_key", name: "Google API Key", evidence: "prefix", insideWord: { needsBreak: "the exact entry of this name finds it there" }, regex: /\b(AIza[0-9A-Za-z_-]{35})\b/g },
  { type: "api_key", name: "xAI API Key", evidence: "prefix", insideWord: { shape: /xai-[A-Za-z0-9]{20,400}/g, is: notWritten(4) }, regex: /\b(xai-[a-zA-Z0-9]{20,})/g },
  { type: "api_key", name: "Stripe Live Key", evidence: "prefix", insideWord: { shape: /sk_live_[A-Za-z0-9]{24,247}/g, is: notWritten(8), endsWords: { unless: hasRandomTexture } }, regex: /\b(sk_live_[a-zA-Z0-9]{20,})/g, confirmed: { is: (v) => v.length >= 32 && notWritten(8)(v), source: "vendor page: Stripe, API keys (prefix); the shortest length, 24, is assumed" } },
  { type: "api_key", name: "Stripe Test Key", evidence: "prefix", insideWord: { shape: /sk_test_[A-Za-z0-9]{24,247}/g, is: notWritten(8), endsWords: { unless: hasRandomTexture } }, regex: /\b(sk_test_[a-zA-Z0-9]{20,})/g, confirmed: { is: (v) => v.length >= 32 && notWritten(8)(v), source: "vendor page: Stripe, API keys (prefix); the shortest length, 24, is assumed" } },
  { type: "api_key", name: "Sendgrid Key", evidence: "prefix", insideWord: { shape: /SG\.[\w-]{22}\.[\w-]{43}/g, is: notWritten(3) }, regex: /\b(SG\.[a-zA-Z0-9_-]{22,}\.[a-zA-Z0-9_-]{20,})/g, confirmed: { is: (v) => /^SG\.[\w-]{22}\.[\w-]{43}$/.test(v) && notWritten(3)(v), source: "vendor page: Twilio SendGrid, API keys (69 characters); the parts are assumed" } },
  { type: "api_key", name: "Linear API Key", evidence: "prefix", insideWord: { shape: /lin_api_[A-Za-z0-9]{20,400}/g, is: notWritten(8) }, regex: /\b(lin_api_[a-zA-Z0-9]{20,})/g },
  { type: "api_key", name: "WooCommerce Consumer Key", evidence: "prefix", insideWord: { shape: /ck_[a-f0-9]{40}/g, is: isMixedHex, endsWords: { unless: () => false } }, regex: /\b(ck_[a-f0-9]{40})\b/g, confirmed: { is: isMixedHex, source: "vendor page: WooCommerce REST API (prefix); 40 hex from its wc_rand_hash, from memory" } },
  { type: "api_key", name: "WooCommerce Consumer Secret", evidence: "prefix", insideWord: { needsBreak: "words and short names of all kinds end in `cs_` (`docs_`, `vcs_`, `metrics_`), and forty hex behind one are a commit", inBytes: /cs_[a-f0-9]{40}/g }, regex: /\b(cs_[a-f0-9]{40})\b/g, confirmed: { is: isMixedHex, source: "vendor page: WooCommerce REST API (prefix); 40 hex from its wc_rand_hash, from memory" } },
  { type: "api_key", name: "Square Token", evidence: "prefix", insideWord: { shape: /sq0[a-z]{3}-[\w-]{20,400}/g, is: notWritten(7) }, regex: /\b(sq0[a-z]{3}-[a-zA-Z0-9_-]{20,})/g },
  // Not `vercel_` and anything: no token starts so but a blob store's, and
  // `vercel_dashboard_settings_page` was hidden as one.
  { type: "api_key", name: "Vercel Token", evidence: "prefix", insideWord: { shape: /vc[piark]_[A-Za-z0-9]{40,200}|vercel_blob_rw_[A-Za-z0-9]{1,60}_[A-Za-z0-9]{20,200}/g }, regex: /\b(vc[piark]_[A-Za-z0-9]{24,}|vercel_blob_rw_[A-Za-z0-9]+_[A-Za-z0-9]{20,})/g, accept: (v) => !isWrittenName(v.replace(/^(?:vercel_blob_rw|vc.)_/, "")), confirmed: { is: (v) => v.startsWith("vc") && v.length >= 44, source: "vendor page: Vercel changelog, new token formats (prefix); the length is assumed" } },
  { type: "api_key", name: "Google OAuth Token", evidence: "prefix", insideWord: { shape: /ya29\.[\w.-]{20,400}/g, is: notWritten(5) }, regex: /\b(ya29\.[\w.-]{20,})/g },
  { type: "api_key", name: "npm Token", evidence: "prefix", insideWord: { shape: /npm_[A-Za-z0-9]{36}/g, is: notWritten(4) }, regex: /\b(npm_[a-zA-Z0-9]{36,})/g, confirmed: { is: (v) => v.length === 40 && notWritten(4)(v), source: "vendor page: GitHub changelog 2021-09-23 (prefix, checksum); gitleaks (36 characters)" } },
  { type: "api_key", name: "Supabase Token", evidence: "prefix", insideWord: { shape: /sbp_[a-f0-9]{40}/g, is: isMixedHex }, regex: /\b(sbp_[a-zA-Z0-9]{20,})/g, confirmed: { is: (v) => /^sbp_[a-f0-9]{40}$/.test(v) && isMixedHex(v), source: "vendor page: Supabase Management API (a masked example of 40 characters)" } },
  // A token this app issues another Agent X or an app on this computer (mcp-serve/peer-auth.ts).
  { type: "api_key", name: "Local Agent X Peer Token", evidence: "prefix", insideWord: { shape: /laxpeer_[\w-]{43}/g, is: notWritten(8) }, regex: /\b(laxpeer_[A-Za-z0-9_-]{40,})/g, confirmed: { is: (v) => v.length === 51 && notWritten(8)(v), source: "this app: mcp-serve/peer-auth.ts" } },

  // ── Cloud provider ──
  { type: "cloud", name: "AWS Access Key", evidence: "prefix", insideWord: { shape: /AKIA[A-Z0-9]{16}/g, is: (v) => !v.startsWith("AKIAPACIFIC"), blobOf: (v) => ({ letters: /^(?=.*\d)[A-Z2-7]+$/.test(v) ? /[A-Z0-9]/ : /[\w+/-]/, most: 16 }) }, regex: /\b(AKIA[A-Z0-9]{16})/g, confirmed: { is: (v) => /^AKIA[A-Z2-7]{16}$/.test(v) && !/^AKIAPACIFIC|EXAMPLE$/.test(v), source: "vendor page: AWS, IAM identifiers (prefix); gitleaks (20 characters, base32)" } },
  // A name and a length: forty characters with no structure of their own.
  { type: "cloud", name: "AWS Secret Key", evidence: "prefix", insideWord: { asksForNone: true }, regex: /(?:aws_secret_access_key|secret_key)\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi },
  { type: "cloud", name: "GCP Service Account", evidence: "marker", insideWord: { asksForNone: true }, regex: /"type"\s*:\s*"service_account"/g },

  // ── Version control ──
  { type: "vcs", name: "GitHub PAT", evidence: "prefix", insideWord: { shape: /ghp_[A-Za-z0-9]{36}/g, is: notWritten(4) }, regex: /\b(ghp_[a-zA-Z0-9]{36,})/g, confirmed: GITHUB_FORMAT },
  { type: "vcs", name: "GitHub Fine-grained PAT", evidence: "prefix", insideWord: { shape: /github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}/g, is: notWritten(11) }, regex: /\b(github_pat_[a-zA-Z0-9_]{20,})/g, confirmed: { is: (v) => /^github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}$/.test(v) && notWritten(11)(v), source: "vendor page: GitHub, about authentication (prefix); gitleaks (82 characters); the two parts are assumed" } },
  { type: "vcs", name: "GitHub OAuth", evidence: "prefix", insideWord: { shape: /gho_[A-Za-z0-9]{36}/g, is: notWritten(4) }, regex: /\b(gho_[a-zA-Z0-9]{36,})/g, confirmed: GITHUB_FORMAT },
  // An installation token is `ghs_`, the app's id and a JWT since April 2026.
  { type: "vcs", name: "GitHub App", evidence: "prefix", insideWord: { shape: /ghs_(?:[A-Za-z0-9]{36}|[A-Za-z0-9]{1,20}_eyJ[\w-]{10,400}\.eyJ[\w-]{10,2000}\.[\w-]{20,2000})/g, is: notWritten(4) }, regex: /\b(ghs_(?:[a-zA-Z0-9]{36,}|[a-zA-Z0-9]{1,20}_eyJ[\w-]{10,400}\.eyJ[\w-]{10,}\.[\w-]{20,}))/g, confirmed: { is: (v) => v.includes(".eyJ") || GITHUB_FORMAT.is(v), source: `${GITHUB_FORMAT.source}; ghs_APPID_JWT` } },
  { type: "vcs", name: "GitHub User-to-Server", evidence: "prefix", insideWord: { shape: /ghu_[A-Za-z0-9]{36}/g, is: notWritten(4) }, regex: /\b(ghu_[a-zA-Z0-9]{36,})/g, confirmed: GITHUB_FORMAT },
  { type: "vcs", name: "GitHub Refresh Token", evidence: "prefix", insideWord: { shape: /ghr_[A-Za-z0-9]{36}/g, is: notWritten(4) }, regex: /\b(ghr_[a-zA-Z0-9]{36,})/g, confirmed: GITHUB_FORMAT },
  { type: "vcs", name: "GitLab PAT", evidence: "prefix", insideWord: { shape: /glpat-[\w-]{20}/g, is: notWritten(6) }, regex: /\b(glpat-[a-zA-Z0-9_-]{20,})/g, confirmed: { is: (v) => v.length === 26 && notWritten(6)(v), source: "vendor page: GitLab, token overview (prefix); gitleaks (20 characters)" } },

  // ── Communication ──
  { type: "comm", name: "Slack Token", evidence: "prefix", insideWord: { shape: /xox[bpas]-[A-Za-z0-9-]{20,200}/g, is: notWritten(5) }, regex: /\b(xox[bpas]-[a-zA-Z0-9-]{20,})/g, confirmed: { is: (v) => /^xox[bpas]-(?:\d{9,14}-){1,3}[A-Za-z0-9]{24,64}$/.test(v) && !isWrittenName(v.slice(v.lastIndexOf("-") + 1)), source: "vendor page: Slack, tokens (prefix, a secret of 32 as a rule); gitleaks (the numbers before it)" } },
  { type: "comm", name: "Telegram Bot Token", evidence: "prefix", insideWord: { shape: /\d{8,10}:AA[\w-]{33}/g, is: (v) => !isWrittenName(v.slice(v.indexOf(":") + 1)) }, regex: /\b(\d{8,10}:[A-Za-z0-9_-]{35})(?!\w)/g, confirmed: { is: (v) => v.includes(":A") && !isWrittenName(v.slice(v.indexOf(":") + 1)), source: "vendor page: Telegram Bot API (its example: an id, a colon, 35 characters from an A); gitleaks (the same)" } },
  // The first segment is base64 of a snowflake user id — 24 chars for an
  // 18-digit id, 28 for a 20-digit one — so it is BOUNDED. Left open as
  // `{23,}` it was the one catastrophic backtracker in the catalog: on a long
  // alphanumeric run (any base64 blob, and every decoded view the evasion pass
  // feeds back through here) the greedy class ate the whole run, failed the
  // `\.`, and unwound a character at a time from every `M`/`N` — O(n^2). It
  // measured 1634ms of the 1638ms spent scanning one 150KB view, and 21.8s of
  // a 21.9s encoded-view scan. An upper bound costs no real token.
  { type: "comm", name: "Discord Token", evidence: "prefix", insideWord: { asksForNone: true }, regex: /([MN][A-Za-z\d]{23,32}\.[\w-]{6}\.[\w-]{27,})/g, confirmed: { is: (v) => /^\d{17,20}$/.test(Buffer.from(v.split(".")[0], "base64").toString("latin1")), source: "vendor page: Discord API reference (its example: the bot's numeric id in base64, then two parts)" } },

  // ── Cryptographic ──
  { type: "crypto", name: "Private Key (PEM)", evidence: "format", source: "RFC 7468", block: true, insideWord: { asksForNone: true }, find: blockSearch(PEM_BEGIN, PEM_END), regex: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----[\s\S]*?-----END\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/g },
  // Bare PEM BEGIN marker. "Private Key (PEM)" above requires a matching END
  // block; a truncated/streamed key that shows only the header must still trip
  // (taint + egress). A bare BEGIN-PRIVATE-KEY line is never benign content.
  { type: "crypto", insideWord: { asksForNone: true }, name: "Private Key Marker (PEM)", evidence: "marker", regex: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+|DSA\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/g },
  // No entry for a certificate: it is made to be shown to whoever connects.
  // JWT: three base64url segments. The leading `eyJ` is base64url of `{"`, so a
  // JWT header/payload always starts there — a strong, low-FP anchor. Gates
  // egress now too: a model-emitted JWT in an outbound body is a token leak.
  { type: "crypto", name: "JWT", evidence: "format", source: "RFC 7519", insideWord: { shape: "its own" }, regex: /\b(eyJ[A-Za-z0-9_-]{18,}\.eyJ[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{18,})/g, find: jwtSearch({ header: [18, Infinity], payload: [18, Infinity], signature: [18, Infinity], jsonPayload: true, captured: true }) },

  // ── Database ──
  // One that carries a credential: a password (`redis://:pw@host` names no
  // user, and one may hold `/` or `?`), a credential-named parameter, or a
  // token standing as the user. Without one it is an address:
  // `postgres://localhost:5432/app` was masked and registered, so a server's
  // "connected" line lost it and every later call was refused. Each part is
  // bounded: left open, `mysql://:` repeated was quadratic (600 KB, 19 s).
  { type: "database", name: DATABASE_URL, evidence: "connection", insideWord: { asksForNone: true }, ...openTailed(`${DATABASE_SCHEME}[^\\s"'@:]{0,128}:[^\\s"'@]{1,256}@`, REST_OF_WORD), holds: "://", secretPart: USERINFO_PASSWORD, standIn: isDocumentedSignIn },
  { type: "database", name: DATABASE_URL, evidence: "connection", insideWord: { asksForNone: true }, ...openTailed(`${DATABASE_SCHEME}[^\\s"'?]{0,256}\\?(?:[^\\s"']{0,256}?[&;])?(?:ssl)?(?:password|passwd|pass|pwd|secret|token)=[^\\s"'&]+`, REST_OF_WORD), holds: "://", secretPart: /[?&;](?:ssl)?(?:password|passwd|pass|pwd|secret|token)=([^\s"'&]+)/i },
  { type: "database", name: DATABASE_URL, evidence: "connection", insideWord: { asksForNone: true }, regex: new RegExp(`${DATABASE_SCHEME}([^\\s"'@:/?]{16,256})@`, "gi"), holds: "://", namesNotValue: ({ value }) => !looksRandom(value) },

  // ── Generic shapes ──
  // The 20-character floor is deliberate: every real bearer token is longer,
  // and without it ordinary prose ("Bearer token") would be reported too. A
  // shorter one is masked in error text and logs (error-text-mask.ts).
  { type: "generic", name: "Bearer Token", evidence: "label", insideWord: { asksForNone: true }, regex: /Bearer\s+([a-zA-Z0-9._\-]{20,})/gi },
  // `oauth:<token>` (chat-platform OAuth). The Anthropic adapter's own redactor
  // masked it before provider errors moved to this catalog (acbef40a7).
  { type: "generic", name: "OAuth Token (oauth: prefix)", evidence: "label", insideWord: { needsBreak: "a label and any value: no vendor's prefix tells it" }, regex: /\boauth:([a-zA-Z0-9_\-.]{16,})/gi },
  // Basic auth carries base64(user:password) — same leak class as Bearer.
  { type: "generic", name: "Basic Auth Header", evidence: "label", insideWord: { asksForNone: true }, regex: /Basic\s+([A-Za-z0-9+/]{16,}={0,2})/g },
  // Requires a real URL scheme and userinfo chars that can't span JSON/prose
  // punctuation (no quotes/slashes/@) — a bare `//a:b@c` or a schema.org JSON-LD
  // blob (`//schema.org","@type":…@…`) is not a credential.
  // The scheme is bounded (RFC 3986: ALPHA then ALPHA/DIGIT/"+"/"-"/"."; the
  // longest IANA-registered scheme is ~20 chars), and leaving it open as `*`
  // made this the catalog's worst backtracker. The derived-view catalog strips
  // the leading word-boundary anchor (so a prefix byte cannot hide a key), and
  // without it the greedy class ate a whole 150KB alphanumeric run, failed the
  // "://", and unwound one char at a time from EVERY offset -- 21,200ms of a
  // 21,236ms view scan. Capping the scheme makes that unwind O(32), not O(n).
  { type: "generic", name: "Password in URL", evidence: "label", insideWord: { needsBreak: "an address, which no vendor's prefix tells: a letter before it is taken for its scheme's own" }, ...openTailed(`\\b[a-z][a-z0-9+.-]{0,31}:\\/\\/[^\\s:@/"']+:[^\\s@/"']+@[^\\s/"']`, "[^\\s/\"']*"), holds: "://", secretPart: USERINFO_PASSWORD, standIn: isDocumentedSignIn },
  // Key list from CREDENTIAL_KEY_NAMES so this and the threat-scoring classifier
  // can never recognise different keys again (see that constant's doc comment).
  // The value needs 8 characters that aren't mask characters: a masked display
  // (`gh auth status` prints `Token: gho_****…`) carries only its public prefix,
  // and withholding it hid the whole command's output from the model.
  // Key, separator and value share one line: a prompt is not an assignment.
  // `\s*` let ssh's `root@localhost's password:` take the NEXT line's status
  // marker as its value, which was then withheld and registered, and every
  // later command printing that marker was refused (TB2 qemu-alpine-ssh,
  // 2026-10-27).
  // A value that is a name for the credential (an environment variable, a
  // property path, a placeholder, a call) is not the credential: see
  // namesWhereCredentialLives above.
  {
    type: "generic", name: "Key-Value Secret", evidence: "label", anyValue: true, insideWord: { asksForNone: true },
    regex: new RegExp(`(?:${CREDENTIAL_KEY_NAMES})[ \\t]*[:=][ \\t]*["']?(?=(?:[*•]*[^\\s"',*•]){8})([^\\s"',]{12,}${VALUE_BEHIND})`, "gi"),
    namesNotValue: isCodeForCredential,
    standIn: isStandInValue,
  },
  { type: "generic", name: "Base64 Secret Assignment", evidence: "label", insideWord: { asksForNone: true }, regex: /(?:private[_-]?key|client[_-]?secret|signing[_-]?key)[ \t]*[:=][ \t]*["']?([A-Za-z0-9+/=]{40,})/gi },
] satisfies CredentialPattern[] as CredentialPattern[]).map((entry) => ({ ...entry, regex: forAnyLength(entry.regex), ...(entry.tail && { tail: forAnyLength(entry.tail) }) }));

/**
 * Flat list of just the regexes, derived from the structured catalog.
 * A bare regex does not carry `namesNotValue`: to find credentials, scan
 * through `catalogMatches` (or call `redact()` / `scanForSecrets`), never these.
 */
export const CREDENTIAL_KEY_PATTERNS: readonly RegExp[] = CREDENTIAL_PATTERNS.map((p) => p.regex);

const EXACT_FORMATS = CREDENTIAL_PATTERNS.filter((p) => p.evidence === "exact");

/** Where each key of an exact format stands in `text`: for a file being read,
 *  which gets no scan for the other shapes. */
export function knownKeyFormatSpans(text: string): Array<{ start: number; end: number; name: string }> {
  return EXACT_FORMATS.flatMap((pattern) => [...catalogMatches(pattern, text)].map((m) => ({ start: m.index, end: m.index + m[0].length, name: pattern.name })));
}

/** Mask a secret value: prefix only, never suffix. */
export function maskValue(value: string): string {
  if (value.length <= 12) return "[REDACTED]";
  return value.slice(0, 4) + "...[REDACTED]";
}

/** Every whole private key block, replaced. As one pattern (`BEGIN…END`) each
 *  BEGIN with no END rescans the rest of the text; here the END is looked for
 *  once from where the last block closed, and not again once there is none. */
export function replacePemBlocks(text: string, replace: (block: string) => string): string {
  const begin = new RegExp(PEM_BEGIN.source, "g");
  const end = new RegExp(PEM_END.source, "g");
  let out = "";
  let done = 0;
  for (let open = begin.exec(text); open; open = begin.exec(text)) {
    end.lastIndex = begin.lastIndex;
    const close = end.exec(text);
    if (!close) break;
    out += text.slice(done, open.index) + replace(text.slice(open.index, end.lastIndex));
    done = end.lastIndex;
    begin.lastIndex = done;
  }
  return done === 0 ? text : out + text.slice(done);
}

/**
 * JWTs whose segments are under the catalog's 18 characters, or that sit
 * straight after a letter. Both the header and the payload are base64url of
 * `{"`, so both start `eyJ`: that pair is the format. Read by hand from each
 * `.eyJ`, because a pattern that may start at any `eyJ` rescans a long run
 * from each of them.
 */
function maskJwts(text: string): string {
  if (!text.includes(".eyJ")) return text;
  return text.replace(/(?<![\w-])[\w-]+\.[\w.-]*/g, (run) => {
    let out = "";
    let done = 0;
    for (let dot = run.indexOf(".eyJ"); dot !== -1; dot = run.indexOf(".eyJ", dot + 1)) {
      if (dot < done) continue;
      const header = run.slice(Math.max(done, run.lastIndexOf(".", dot - 1) + 1), dot);
      const at = header.indexOf("eyJ");
      const payloadEnd = segmentEnd(run, dot + 1);
      if (at === -1 || header.length - at < 12 || payloadEnd - dot < 9) continue;
      const end = run[payloadEnd] === "." ? segmentEnd(run, payloadEnd + 1) : payloadEnd;
      out += run.slice(done, dot - header.length + at) + maskValue(run.slice(dot - header.length + at, end));
      done = end;
    }
    return done === 0 ? run : out + run.slice(done);
  });
}

function segmentEnd(run: string, from: number): number {
  const dot = run.indexOf(".", from);
  return dot === -1 ? run.length : dot;
}

/** `text` with every key of an exact format masked. */
export function maskKnownKeyFormats(text: string): string {
  let out = maskJwts(text);
  for (const { regex, accept } of EXACT_FORMATS) {
    out = out.replace(regex, (value) => (accept && !accept(value) ? value : maskValue(value)));
  }
  return out;
}

/**
 * The display form of a value the model is shown INSTEAD of a secret: its
 * public prefix and a run of `*` (`gho_****`), the same shape `gh auth status`
 * prints. The prefix keeps the value identifiable (which key, which vendor);
 * the `*` run is the mask alphabet the Key-Value shape above excludes, and the
 * result is too short for every prefix shape, so a masked display never scans
 * as a secret again — masking is idempotent and the masked text can leave the
 * box. Prefix only, never a suffix: four trailing characters of a key are
 * still four characters of the key.
 */
export function maskForDisplay(value: string): string {
  return (value.length >= 16 ? value.slice(0, 4) : "") + "****";
}

/** Whether `value` is already a maskForDisplay rendering (`gho_****`, `****`). */
export function isMaskedDisplay(value: string): boolean {
  return /^[^*]{0,4}\*{4}$/.test(value);
}

/** `text` with every match of the entry replaced. One whose secret is a mask
 *  already stays, and the search goes on right behind the mask, as in
 *  `catalogMatches`: in a loop, since a line may hold any number of them. */
function replaceEach(text: string, pattern: CredentialPattern, by: (match: RegExpExecArray) => string): string {
  if (pattern.holds && !text.includes(pattern.holds)) return text;
  const own = { ...pattern, regex: new RegExp(pattern.regex.source, pattern.regex.flags) };
  let out = "";
  let done = 0;
  for (let match = nextMatch(own, text); match; match = nextMatch(own, text)) {
    const masked = maskedUpTo(own, match);
    if (masked !== null) {
      own.regex.lastIndex = match.index + masked;
      continue;
    }
    withTail(own, match, text);
    out += text.slice(done, match.index) + by(match);
    done = own.regex.lastIndex;
  }
  return done === 0 ? text : out + text.slice(done);
}

/** The match with its captured value masked, as `replace` gives it and in less
 *  time. Only where the mask holds a `$`, which `replace` reads as its own, is it
 *  left to `replace`. */
function maskWithin(match: string, captured: string): string {
  const masked = maskValue(captured);
  if (masked.includes("$")) return match.replace(captured, masked);
  const at = match.indexOf(captured);
  return match.slice(0, at) + masked + match.slice(at + captured.length);
}

/**
 * Replace inline credentials in `text` with masked placeholders.
 * Use for tool output / log lines before they reach the model or persistent storage.
 *
 * Patterns with a capture group mask just the captured secret (preserving
 * surrounding label/punctuation); patterns without a capture group mask the
 * entire match (PEM blocks, etc.).
 *
 * `spare`: matches the caller has already judged harmless and wants kept
 * (error-text-mask.ts). Numbers are kept here too: `tokens: 128000000000` is a
 * count, except under a password's name, where a number is a password.
 * `effect`: the row of evidence.ts the text answers to.
 */
export function redact(text: string, spare?: (pattern: CredentialPattern, value: string) => boolean, effect: "hide:display" | "hide:error-text" = "hide:display"): string {
  let result = hasSecretEffect("exact", effect) ? maskKnownKeyFormats(text) : text;
  if (hasSecretEffect("format", effect)) result = replacePemBlocks(result, maskValue);
  for (const pattern of CREDENTIAL_PATTERNS) {
    if (pattern.block || pattern.evidence === "exact") continue; // replaced above
    const before = result;
    result = replaceEach(before, pattern, (found) => {
      const [match, captured] = found;
      const value = captured ?? match;
      if (!hasSecretEffect(patternEvidence(pattern, value), effect) || (pattern.accept && !pattern.accept(value))) return match;
      if (captured !== undefined && pattern.namesNotValue?.(inContext(pattern, found, found.index, before))) return match;
      if (pattern.anyValue && isPlainNumber(captured) && !PASSWORD_LABEL.test(match)) return match;
      if (spare?.(pattern, value)) return match;
      if (captured !== undefined && captured.length > 12) {
        return maskWithin(match, captured);
      }
      return maskValue(match);
    });
  }
  return result;
}

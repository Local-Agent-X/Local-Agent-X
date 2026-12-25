// ── Key formats that are masked but never reported ──
// `redact()` runs these beside the catalog (credential-patterns.ts), on
// everything it is given: chat text, tool metadata, memory writes. Every tool
// result is masked for them too, a file's own text included
// (data-lineage/secret-values.ts, through knownKeyFormatSpans). So only a
// format with a fixed prefix and a known length or alphabet belongs here, one
// that ordinary text, a file name or a base64 blob cannot be. What only looks
// like a key (a short value, a word after `Bearer`) is masked in error text
// and logs alone: error-text-mask.ts.
//
// They are kept out of CREDENTIAL_PATTERNS because a catalog match also blocks
// egress, asks the owner and registers the value as a secret.

import { jwtRole } from "./public-values.js";

/** Mask a secret value: prefix only, never suffix. */
export function maskValue(value: string): string {
  if (value.length <= 12) return "[REDACTED]";
  return value.slice(0, 4) + "...[REDACTED]";
}

// ── Random, or words? ──
// `Phase2-Settings-Page` and `TransformerTokenizerConfigurations` have a key's
// alphabet too. What they do not have is a key's texture: in random characters
// the kind (lower, upper, digit) changes at about 6 of 10 steps, in words
// joined together, Title Case included, at 1 to 3 of 10.

const kindOf = (code: number): number => (code >= 97 && code <= 122 ? 1 : code >= 65 && code <= 90 ? 2 : code >= 48 && code <= 57 ? 3 : 0);

/** The share of steps, inside unbroken runs of letters and digits, where the
 *  kind of character changes. */
export function kindChanges(value: string): number {
  let steps = 0;
  let changes = 0;
  for (let i = 1; i < value.length; i++) {
    const a = kindOf(value.charCodeAt(i - 1));
    const b = kindOf(value.charCodeAt(i));
    if (!a || !b) continue;
    steps++;
    if (a !== b) changes++;
  }
  return steps === 0 ? 0 : changes / steps;
}

function random(value: string): boolean {
  return /\d/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value) && kindChanges(value) >= 0.38;
}

/** One unbroken random run of 20 or more, or the marker OpenAI puts in its keys. */
function hasRandomRun(value: string): boolean {
  return value.includes("T3BlbkFJ") || (value.match(/[A-Za-z0-9]{20,}/g) ?? []).some(random);
}

const count = (value: string, kind: RegExp): number => value.match(kind)?.length ?? 0;

interface KeyFormat {
  /** What the note on a masked result calls it. */
  name: string;
  regex: RegExp;
  /** What the body has to be, where words could fill the format as well. */
  accept?: (value: string) => boolean;
}

// Every one stands on its own: not the end of a word (`task-`, `fork_`), nor a
// stretch of a longer run, which is what a base64 blob is. When in doubt the
// text is left alone: a wrong mask in a chat or a memory is permanent, and
// error text and logs have error-text-mask.ts behind them. The source of each
// length is named; "assumed" means none was found.
const KEY_FORMATS: readonly KeyFormat[] = [
  // The catalog stops at the first `-` or `_` of the body (gitleaks: 58 or 74 a side).
  { name: "OpenAI Key", regex: /(?<![A-Za-z0-9])sk-(?:proj|svcacct|admin)-[\w-]{40,}/g, accept: hasRandomRun },
  { name: "OpenRouter Key", regex: /(?<![A-Za-z0-9])sk-or-v1-[0-9a-f]{64}(?![\w-])/g }, // OpenRouter's documentation
  { name: "xAI Key", regex: /(?<![\w-])xai-\w{80}(?![\w-])/g, accept: random }, // trufflehog; the catalog stops at `_`
  { name: "Google API Key", regex: /(?<![\w+/-])AIza[\w-]{35}(?![\w-])/g, accept: random }, // gitleaks; the catalog misses one ending in `-`
  // Cerebras: the prefix is documented, the body assumed (lower case and digits).
  { name: "Cerebras Key", regex: /(?<![\w-])csk-[a-z0-9]{40,64}(?![\w-])/g, accept: (v) => count(v, /\d/g) >= 5 },
  { name: "Groq Key", regex: /(?<![\w-])gsk_[A-Za-z0-9]{52}(?![\w-])/g, accept: random }, // Groq: trufflehog
  // Hugging Face: gitleaks. Letters only, so a CamelCase name fits but for its few capitals.
  { name: "Hugging Face Token", regex: /(?<![\w-])hf_[A-Za-z]{34}(?![\w-])/g, accept: (v) => count(v, /[A-Z]/g) >= 9 && count(v, /[a-z]/g) >= 9 },
  { name: "Perplexity Key", regex: /(?<![\w-])pplx-[A-Za-z0-9]{48}(?![\w-])/g, accept: random }, // Perplexity: gitleaks
  { name: "NVIDIA Key", regex: /(?<![\w-])nvapi-[\w-]{64}(?![\w-])/g, accept: random }, // NVIDIA: trufflehog
  { name: "ElevenLabs Key", regex: /(?<![\w-])sk_[a-f0-9]{48}(?![\w-])/g }, // ElevenLabs: trufflehog
  { name: "Google OAuth Client Secret", regex: /(?<![\w-])GOCSPX-[\w-]{20,28}(?![\w-])/g, accept: random }, // Google OAuth client secret: keyhog
  { name: "Slack App Token", regex: /(?<![\w-])xapp-\d-[A-Z0-9]{5,20}-\d{5,20}-[a-z0-9]{20,128}(?![\w-])/g }, // Slack app token: gitleaks
  { name: "Stripe Restricted Key", regex: /(?<![\w-])rk_(?:live|test|prod)_[A-Za-z0-9]{10,247}(?![\w-])/g, accept: (v) => random(v.slice(8)) }, // Stripe restricted key: gitleaks
  { name: "Stripe Webhook Secret", regex: /(?<![\w-])whsec_[A-Za-z0-9]{32,64}(?![\w-])/g, accept: random }, // Stripe webhook secret: keyhog
  // AWS temporary key: gitleaks. One in thirty has no digit and is left: so is a company's name.
  { name: "AWS Temporary Key", regex: /(?<![\w+/-])ASIA[A-Z2-7]{16}(?![\w+/-])/g, accept: (v) => /\d/.test(v) },
];

const PEM_BEGIN = /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/g;
const PEM_END = /-----END\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/g;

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
  return text.replace(/(?<![\w-])[\w-]+(?:\.[\w-]*)+/g, (run) => {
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

/** `text` with every known key format masked. */
export function maskKnownKeyFormats(text: string): string {
  let out = maskJwts(text);
  for (const { regex, accept } of KEY_FORMATS) {
    out = out.replace(regex, (value) => (accept && !accept(value) ? value : maskValue(value)));
  }
  return out;
}

/** A Supabase service key, which bypasses every row's access rule: a JWT like
 *  the public anon key beside it, told apart only by the role it claims. */
const SERVICE_KEY: KeyFormat = {
  name: "Supabase Service Key", regex: /(?<![\w-])eyJ[\w-]{8,2000}\.eyJ[\w-]{8,8000}\.[\w-]{8,2000}/g, accept: (v) => jwtRole(v) === "service_role",
};
const SPAN_FORMATS: readonly KeyFormat[] = [...KEY_FORMATS, SERVICE_KEY];

/** Where each key of a known format stands in `text`, for a caller that masks
 *  in its own form. No other JWT is in it: they are the catalog's, and one in a
 *  file is often public. */
export function knownKeyFormatSpans(text: string): Array<{ start: number; end: number; name: string }> {
  return SPAN_FORMATS.flatMap(({ name, regex, accept }) =>
    [...text.matchAll(regex)]
      .filter(([value]) => !accept || accept(value))
      .map((m) => ({ start: m.index, end: m.index + m[0].length, name })));
}

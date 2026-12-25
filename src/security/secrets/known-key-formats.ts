// ── Key formats that are masked but never reported ──
// `redact()` runs these beside the catalog (credential-patterns.ts), on
// everything it is given: chat text, tool metadata, memory writes. So only a
// format with a fixed prefix and a known length or alphabet belongs here, one
// that ordinary text, a file name or a base64 blob cannot be. What only looks
// like a key (a short value, a word after `Bearer`) is masked in error text
// and logs alone: error-text-mask.ts.
//
// They are kept out of CREDENTIAL_PATTERNS because a catalog match also blocks
// egress, asks the owner and registers the value as a secret.

/** Mask a secret value: prefix only, never suffix. */
export function maskValue(value: string): string {
  if (value.length <= 12) return "[REDACTED]";
  return value.slice(0, 4) + "...[REDACTED]";
}

/** Digits and both cases: what a slug of the same length is not. */
function mixed(value: string): boolean {
  return /\d/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value);
}

interface KeyFormat {
  regex: RegExp;
  /** A further check on the match, for a prefix a slug could carry too. */
  accept?: (value: string) => boolean;
}

// Every one but the two typed `sk-` shapes stands on its own: not a stretch of
// a longer run of the same characters, which is what a base64 blob is. The
// source of each length is named; "assumed" means none was found.
const KEY_FORMATS: readonly KeyFormat[] = [
  // The type tag is 12 characters no other text has, so a key glued onto a word is one too.
  { regex: /sk-ant-(?:api|oat|ort|sid|admin)\d\d-[\w-]{20,}/g },
  // The catalog stops at the first `-` or `_` of the body (gitleaks: 58 or 74 a side).
  { regex: /sk-(?:proj|svcacct|admin)-[\w-]{40,}/g, accept: mixed },
  { regex: /sk-or-v1-[0-9a-f]{64}(?![\w-])/g }, // OpenRouter's documentation
  { regex: /(?<![\w-])xai-\w{80}(?![\w-])/g }, // trufflehog; the catalog stops at `_`
  { regex: /(?<![\w+/-])AIza[\w-]{35}(?![\w-])/g }, // gitleaks; the catalog misses one ending in `-`
  // Cerebras: the prefix is documented, the body assumed (lower case and digits).
  { regex: /(?<![\w-])csk-[a-z0-9]{40,64}(?![\w-])/g, accept: (v) => /\d/.test(v) },
  { regex: /(?<![\w-])gsk_[A-Za-z0-9]{52}(?![\w-])/g }, // Groq: trufflehog
  { regex: /(?<![\w-])hf_[A-Za-z]{34}(?![\w-])/g }, // Hugging Face: gitleaks
  { regex: /(?<![\w-])pplx-[A-Za-z0-9]{48}(?![\w-])/g }, // Perplexity: gitleaks
  { regex: /(?<![\w-])nvapi-[\w-]{64}(?![\w-])/g }, // NVIDIA: trufflehog
  { regex: /(?<![\w-])sk_[a-f0-9]{48}(?![\w-])/g }, // ElevenLabs: trufflehog
  { regex: /(?<![\w-])GOCSPX-[\w-]{20,28}(?![\w-])/g }, // Google OAuth client secret: keyhog
  { regex: /(?<![\w-])xapp-\d-[A-Z0-9]{5,20}-\d{5,20}-[a-z0-9]{20,128}(?![\w-])/g }, // Slack app token: gitleaks
  { regex: /(?<![\w-])rk_(?:live|test|prod)_[A-Za-z0-9]{10,247}(?![\w-])/g }, // Stripe restricted key: gitleaks
  { regex: /(?<![\w-])whsec_[A-Za-z0-9]{32,64}(?![\w-])/g }, // Stripe webhook secret: keyhog
  { regex: /(?<![\w+/-])ASIA[A-Z2-7]{16}(?![\w+/-])/g }, // AWS temporary key: gitleaks
];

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

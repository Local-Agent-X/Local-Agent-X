// ── Credential pattern catalog ──
// Single source of truth for "what counts as a credential" across the codebase.
// Consumers today:
//   1. hooks/hook-engine.ts scrubEnv()      → CREDENTIAL_ENV_PREFIXES (env-var NAMES)
//   2. security/credentials.ts redactCredentials() → redact() (inline VALUES)
//   3. security/secret-scanner.ts            → CREDENTIAL_PATTERNS (position-aware scan)
//
// Add new credential shapes to CREDENTIAL_PATTERNS, not in the call sites. A
// key format to mask without reporting it goes in known-key-formats.ts; what
// only looks like a credential is masked in error text and logs alone
// (error-text-mask.ts).

import { looksRandom } from "./entropy-detector.js";
import { maskKnownKeyFormats, maskValue, replacePemBlocks } from "./known-key-formats.js";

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
  /** The match signals that a credential is PRESENT but carries none of its
   *  bytes (a PEM BEGIN line, a service-account type tag). Detection counts
   *  it; the value masker neither hides nor registers it, since blocking the
   *  literal `-----BEGIN CERTIFICATE-----` from ever leaving the box would
   *  protect nothing and break every certificate upload. */
  marker?: true;
  /** The captured value is code naming where the credential lives, not the
   *  credential. Every scan of the catalog drops such a match (`catalogMatches`). */
  namesNotValue?: (value: string) => boolean;
  /**
   * A value that is a stand-in for the credential (`demo-api-key`): a scan for
   * credentials does not report it, so nobody is asked about it. Redaction
   * still masks it. The two differ on purpose: masking a placeholder costs
   * nothing, and a rule that reads a real passphrase as a stand-in must not
   * be the reason it reaches the model unmasked.
   */
  standIn?: (value: string) => boolean;
}

/**
 * Every match of `pattern` in `text` that is a credential: the regex's matches
 * minus those its `namesNotValue` drops. Every scan of the catalog reads
 * through this, so the rule is the same for the raw text, its normalized view
 * and its decoded views.
 */
export function* catalogMatches(pattern: Pick<CredentialPattern, "regex" | "namesNotValue" | "standIn">, text: string): Generator<RegExpExecArray> {
  pattern.regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.regex.exec(text)) !== null) {
    const value = match[1] || match[0];
    if (!pattern.namesNotValue?.(value) && !pattern.standIn?.(value)) yield match;
  }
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
const NAME_SEGMENT = `(?:${ENV_NAME}|[A-Za-z_$][A-Za-z_$]{0,29}[0-9]{0,3})`;
const CODE_NAME_RES: readonly RegExp[] = [
  /^\$\{/, // a template interpolation, ${{ secrets.X }}
  /^\{\{\s*[\w.-]+\s*\}\}$/, // a {{SECRET_NAME}} placeholder
  /^\$[A-Za-z_]\w*$/, // a shell variable
  /^[A-Za-z_$][\w$.]*[([]/, // a call or index: String(key), process.env["X"], os.getenv("X")
  new RegExp(`^${NAME_SEGMENT}(?:\\.${NAME_SEGMENT})+$`), // a property path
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

/** Whether a Key-Value value is a name for the credential rather than the
 *  credential. The punctuation code closes a value with is not part of it. */
export function namesWhereCredentialLives(value: string): boolean {
  const unquoted = value.replace(/^`/, "");
  const bare = unquoted.replace(/[`;)}\]]+$/, "");
  return CODE_NAME_RES.some((re) => re.test(bare) || re.test(unquoted));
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

// ── A variable's name, in a file of credentials ──
// Read word by word (`DB_PASS`, `db.password`, `apiKey`, `GH_PAT`). What the
// name proves differs, so the answer is a class and not a yes. The last word
// decides what the value IS: a `GOOGLE_SHEET_ID` is an identifier and a
// `TOKEN_ENDPOINT` an address, whatever stands before. Otherwise a password's
// name makes any value one (`postgres`); a secret's, any but a switch or an
// address; and a key, a salt or a signature may be an ordinary identifier
// (`PRIMARY_KEY=order_id`), which only the value can tell
// (env-credentials.ts).
const PASSWORD_WORD = /^(?:pass|pwd|pw|pin|pins|passcode|\w*(?:password|passwd|passphrase))$/;
const SECRET_WORD = /^(?:secrets?|credentials?|creds?|bearer|pat|mnemonic|phrase|\w*(?:secret|token|apikey))$/;
const KEY_WORD = /^(?:key|auth|nextauth|authorization|salt|pepper|dsn|hmac|sign|signing|signature|sig|iv|nonce|seed|totp|otp|license|licence|jwt|cookie|cert|encryption)$/;
/** A key whose kind says it is secret, and one whose kind says it is not. */
const SECRET_KEY = /(?:^|_)(?:api|access|private|secret|master|encryption|signing|session|license|service|account)_key(?:_|$)|(?:^|_)(?:recovery|backup)_codes?$/;
const LOOKUP_KEY = /(?:^|_)(?:cache|sort|primary|partition|idempotency|foreign|object|row|routing|translation|i18n|sitemap)_key$/;
/** Last words of a thing's own name: random-looking, and meant to be passed around. */
const IDENTIFIER = /(?:^|_)(?:ids?|sids?|address|addr|ref|arn|region|bucket|project|org|organization|team|tenant|account|channel|pool|scopes?|hash|hasher|program|mint|table|image|sha|commit|fingerprint|digest|checksum|revision|version|email|user|username|domain|namespace|cluster|zone|audience|issuer|realm)$/;
/** Last words that say the value is a fact ABOUT a credential, or where one is. */
const ABOUT = /_(?:url|uri|name|path|file|dir|host|port|ttl|expiry|expiration|expires|in|at|limit|length|count|budget|type|algorithm|alg|enabled|header|prefix|rounds|endpoint|template|options)$|(?:token|auth)_cookie$/;

export type CredentialNameClass = "password" | "secret" | "key" | "identifier" | "about";

/** What a variable's name says its value is, or null when it says nothing. */
export function credentialNameClass(name: string): CredentialNameClass | null {
  const words = name.trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
  const each = words.split("_");
  const password = each.some((w) => PASSWORD_WORD.test(w));
  // A password's hash is the password to whoever can guess at it.
  if (password && each[each.length - 1] === "hash") return "password";
  if (IDENTIFIER.test(words) || LOOKUP_KEY.test(words)) return "identifier";
  if (ABOUT.test(words)) return "about";
  if (password) return "password";
  if (each.some((w) => SECRET_WORD.test(w)) || SECRET_KEY.test(words) || (namesCredential(name) && !/(?:^|_)(?:key|cookie|authorization)$/.test(words))) return "secret";
  return each.some((w) => KEY_WORD.test(w)) ? "key" : null;
}

/** Does the name say the value IS a credential, and not a fact about one? */
export function nameHoldsCredential(name: string): boolean {
  const cls = credentialNameClass(name);
  return cls === "password" || cls === "secret" || cls === "key";
}

const PEM_BLOCK = "Private Key (PEM)";
const DATABASE_URL = "Database Connection String";
const DATABASE_SCHEME = "(?:mongodb|postgres(?:ql)?|mysql|mariadb|rediss?)(?:\\+[a-z]{1,8})?:\\/\\/";
const KEY_VALUE = "Key-Value Secret";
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
export const CREDENTIAL_PATTERNS: readonly CredentialPattern[] = [
  // ── Provider / vendor API keys ──
  { type: "api_key", name: "Anthropic API Key", regex: /\b(sk-ant-[a-zA-Z0-9_-]{20,})/g },
  // OpenAI project/service/admin keys: a typed prefix then a CONTIGUOUS base62
  // body. The generic "OpenAI API Key" shape below stops at the `-` after
  // `proj`/`svcacct`/`admin`, so these scoped keys need their own entry. The
  // contiguous body (no inner `-`/`_`) keeps a hyphenated product slug like
  // `sk-supplement-formula-2026` from false-positiving. Listed BEFORE the
  // generic shape so the more-specific name wins in firstMatchName ordering.
  { type: "api_key", name: "OpenAI Scoped Key", regex: /\b(sk-(?:proj|svcacct|admin)-[A-Za-z0-9]{20,})/g },
  { type: "api_key", name: "OpenAI API Key", regex: /\b(sk-[a-zA-Z0-9]{20,})/g },
  { type: "api_key", name: "Google API Key", regex: /\b(AIza[0-9A-Za-z_-]{35})\b/g },
  { type: "api_key", name: "xAI API Key", regex: /\b(xai-[a-zA-Z0-9]{20,})/g },
  { type: "api_key", name: "Stripe Live Key", regex: /\b(sk_live_[a-zA-Z0-9]{20,})/g },
  { type: "api_key", name: "Stripe Test Key", regex: /\b(sk_test_[a-zA-Z0-9]{20,})/g },
  { type: "api_key", name: "Sendgrid Key", regex: /\b(SG\.[a-zA-Z0-9_-]{22,}\.[a-zA-Z0-9_-]{20,})/g },
  { type: "api_key", name: "Linear API Key", regex: /\b(lin_api_[a-zA-Z0-9]{20,})/g },
  { type: "api_key", name: "WooCommerce Consumer Key", regex: /\b(ck_[a-f0-9]{40})\b/g },
  { type: "api_key", name: "WooCommerce Consumer Secret", regex: /\b(cs_[a-f0-9]{40})\b/g },
  { type: "api_key", name: "Square Token", regex: /\b(sq0[a-z]{3}-[a-zA-Z0-9_-]{20,})/g },
  { type: "api_key", name: "Vercel Token", regex: /\b(vercel_[a-zA-Z0-9_-]{20,})/g },
  { type: "api_key", name: "npm Token", regex: /\b(npm_[a-zA-Z0-9]{36,})/g },
  { type: "api_key", name: "Supabase Token", regex: /\b(sbp_[a-zA-Z0-9]{20,})/g },
  // A token this app issues another Agent X or an app on this computer (mcp-serve/peer-auth.ts).
  { type: "api_key", name: "Local Agent X Peer Token", regex: /\b(laxpeer_[A-Za-z0-9_-]{40,})/g },

  // ── Cloud provider ──
  { type: "cloud", name: "AWS Access Key", regex: /\b(AKIA[A-Z0-9]{16})/g },
  { type: "cloud", name: "AWS Secret Key", regex: /(?:aws_secret_access_key|secret_key)\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi },
  { type: "cloud", name: "GCP Service Account", regex: /"type"\s*:\s*"service_account"/g, marker: true },

  // ── Version control ──
  { type: "vcs", name: "GitHub PAT", regex: /\b(ghp_[a-zA-Z0-9]{36,})/g },
  { type: "vcs", name: "GitHub Fine-grained PAT", regex: /\b(github_pat_[a-zA-Z0-9_]{20,})/g },
  { type: "vcs", name: "GitHub OAuth", regex: /\b(gho_[a-zA-Z0-9]{36,})/g },
  { type: "vcs", name: "GitHub App", regex: /\b(ghs_[a-zA-Z0-9]{36,})/g },
  { type: "vcs", name: "GitHub User-to-Server", regex: /\b(ghu_[a-zA-Z0-9]{36,})/g },
  { type: "vcs", name: "GitHub Refresh Token", regex: /\b(ghr_[a-zA-Z0-9]{36,})/g },
  { type: "vcs", name: "GitLab PAT", regex: /\b(glpat-[a-zA-Z0-9_-]{20,})/g },

  // ── Communication ──
  { type: "comm", name: "Slack Token", regex: /\b(xox[bpas]-[a-zA-Z0-9-]{20,})/g },
  { type: "comm", name: "Telegram Bot Token", regex: /\b(\d{8,10}:[A-Za-z0-9_-]{35})\b/g },
  // The first segment is base64 of a snowflake user id — 24 chars for an
  // 18-digit id, 28 for a 20-digit one — so it is BOUNDED. Left open as
  // `{23,}` it was the one catastrophic backtracker in the catalog: on a long
  // alphanumeric run (any base64 blob, and every decoded view the evasion pass
  // feeds back through here) the greedy class ate the whole run, failed the
  // `\.`, and unwound a character at a time from every `M`/`N` — O(n^2). It
  // measured 1634ms of the 1638ms spent scanning one 150KB view, and 21.8s of
  // a 21.9s encoded-view scan. An upper bound costs no real token.
  { type: "comm", name: "Discord Token", regex: /([MN][A-Za-z\d]{23,32}\.[\w-]{6}\.[\w-]{27,})/g },

  // ── Cryptographic ──
  { type: "crypto", name: PEM_BLOCK, regex: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----[\s\S]*?-----END\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/g },
  // Bare PEM BEGIN marker. "Private Key (PEM)" above requires a matching END
  // block; a truncated/streamed key that shows only the header must still trip
  // (taint + egress). A bare BEGIN-PRIVATE-KEY line is never benign content.
  { type: "crypto", name: "Private Key Marker (PEM)", regex: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|ENCRYPTED\s+|PGP\s+|DSA\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/g, marker: true },
  { type: "crypto", name: "Certificate", regex: /-----BEGIN\s+CERTIFICATE-----/g, marker: true },
  // JWT: three base64url segments. The leading `eyJ` is base64url of `{"`, so a
  // JWT header/payload always starts there — a strong, low-FP anchor. Gates
  // egress now too: a model-emitted JWT in an outbound body is a token leak.
  { type: "crypto", name: "JWT", regex: /\b(eyJ[A-Za-z0-9_-]{18,}\.eyJ[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{18,})/g },

  // ── Database ──
  // One that carries a credential: a password (`redis://:pw@host` names no
  // user, and one may hold `/` or `?`), a credential-named parameter, or a
  // token standing as the user. Without one it is an address:
  // `postgres://localhost:5432/app` was masked and registered, so a server's
  // "connected" line lost it and every later call was refused. Each part is
  // bounded: left open, `mysql://:` repeated was quadratic (600 KB, 19 s).
  { type: "database", name: DATABASE_URL, regex: new RegExp(`${DATABASE_SCHEME}[^\\s"'@:]{0,128}:[^\\s"'@]{1,256}@[^\\s"']*`, "gi") },
  { type: "database", name: DATABASE_URL, regex: new RegExp(`${DATABASE_SCHEME}[^\\s"'?]{0,256}\\?(?:[^\\s"']{0,256}?[&;])?(?:ssl)?(?:password|passwd|pass|pwd|secret|token)=[^\\s"'&]+[^\\s"']*`, "gi") },
  { type: "database", name: DATABASE_URL, regex: new RegExp(`${DATABASE_SCHEME}([^\\s"'@:/?]{16,256})@`, "gi"), namesNotValue: (user) => !looksRandom(user) },

  // ── Generic shapes ──
  // The 20-character floor is deliberate: every real bearer token is longer,
  // and without it ordinary prose ("Bearer token") would be reported too. A
  // shorter one is masked in error text and logs (error-text-mask.ts).
  { type: "generic", name: "Bearer Token", regex: /Bearer\s+([a-zA-Z0-9._\-]{20,})/gi },
  // `oauth:<token>` (chat-platform OAuth). The Anthropic adapter's own redactor
  // masked it before provider errors moved to this catalog (acbef40a7).
  { type: "generic", name: "OAuth Token (oauth: prefix)", regex: /\boauth:([a-zA-Z0-9_\-.]{16,})/gi },
  // Basic auth carries base64(user:password) — same leak class as Bearer.
  { type: "generic", name: "Basic Auth Header", regex: /Basic\s+([A-Za-z0-9+/]{16,}={0,2})/g },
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
  { type: "generic", name: "Password in URL", regex: /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:@/"']+:[^\s@/"']+@[^\s/"']+/gi },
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
    type: "generic", name: KEY_VALUE,
    regex: new RegExp(`(?:${CREDENTIAL_KEY_NAMES})[ \\t]*[:=][ \\t]*["']?(?=(?:[*•]*[^\\s"',*•]){8})([^\\s"',]{12,})`, "gi"),
    namesNotValue: namesWhereCredentialLives,
    standIn: isPlaceholderValue,
  },
  { type: "generic", name: "Base64 Secret Assignment", regex: /(?:private[_-]?key|client[_-]?secret|signing[_-]?key)[ \t]*[:=][ \t]*["']?([A-Za-z0-9+/=]{40,})/gi },
];

/**
 * Flat list of just the regexes, derived from the structured catalog.
 * A bare regex does not carry `namesNotValue`: to find credentials, scan
 * through `catalogMatches` (or call `redact()` / `scanForSecrets`), never these.
 */
export const CREDENTIAL_KEY_PATTERNS: readonly RegExp[] = CREDENTIAL_PATTERNS.map((p) => p.regex);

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
 */
export function redact(text: string, spare?: (pattern: CredentialPattern, value: string) => boolean): string {
  let result = replacePemBlocks(maskKnownKeyFormats(text), maskValue);
  for (const pattern of CREDENTIAL_PATTERNS) {
    if (pattern.name === PEM_BLOCK) continue; // replaced above: as a pattern it is quadratic
    const p = new RegExp(pattern.regex.source, pattern.regex.flags);
    result = result.replace(p, (match, captured) => {
      if (typeof captured === "string" && pattern.namesNotValue?.(captured)) return match;
      if (pattern.name === KEY_VALUE && isPlainNumber(captured) && !PASSWORD_LABEL.test(match)) return match;
      if (spare?.(pattern, typeof captured === "string" ? captured : match)) return match;
      if (captured && captured.length > 12) {
        return match.replace(captured, maskValue(captured));
      }
      return maskValue(match);
    });
  }
  return result;
}

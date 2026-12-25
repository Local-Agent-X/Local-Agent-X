/**
 * Data Lineage — sensitive-path & secret detection (stateless)
 *
 * The shape-based classifiers that decide whether a file path is sensitive
 * (read-taint or attachment sink), whether text contains secret-shaped spans,
 * and how to redact them. Pure functions — no per-session state lives here;
 * callers feed results into the taint registry (taint.ts).
 */

import { readFileSync, statSync } from "node:fs";
import { containsNulByte } from "../binary-sniff.js";
import { envCredentials, envSecretEvidence, hasSecretEffect, parseEnvFile, scanForSecrets, secretsWithEffect, type SecretEffect } from "../security/secrets/index.js";
import { isEnvTemplate } from "../security/layer/sensitive-paths.js";
import { isAppAtRestSecretBasename } from "../security/secrets/index.js";
import { classifySensitivePath, isAppAtRestSecretUnderLax } from "../security/layer/index.js";
import { getLaxDir } from "../lax-data-dir.js";

function isCleanText(filePath: string): boolean {
  try {
    const bytes = readFileSync(filePath);
    if (bytes.length > SECRET_SCAN_CAP || containsNulByte(bytes)) return false;
    const text = bytes.toString("utf-8");
    return secretsWithEffect(text, "refuse:template-file").length === 0 &&
      !envCredentials(parseEnvFile(text).assignments).some((c) => c.secrets.some((s) => hasSecretEffect(envSecretEvidence(s), "refuse:template-file")));
  } catch {
    return false; // not there to be judged
  }
}

function pathSegments(p: string): string[] {
  return p.split(/[\\/]/).filter(Boolean);
}

/**
 * Check if a file path is sensitive (triggers taint on read).
 *
 * Matches by file shape, NOT by substring. The prior implementation used
 * unanchored patterns like `/password/i` and `/credentials/i` that fired on
 * `password_audit.log`, `tokenizer.py`, and any README mentioning secrets —
 * generating enough false positives that users stopped trusting the gate.
 * This version anchors on basename, extension, or known credential-directory
 * locations only.
 */
export function isSensitivePath(filePath: string): boolean {
  if (!filePath) return false;
  const segs = pathSegments(filePath);
  if (segs.length === 0) return false;
  const base = segs[segs.length - 1].toLowerCase();

  // The shared credential-file catalog (security/sensitive-paths.ts) owns the
  // basename / `.env.` / extension / dir-scoped / cred-dir SHAPE checks — the ONE
  // source of truth the file-access gate (matchesSensitivePath) also consumes, so
  // the gate stays a provable superset of this taint classifier.
  if (classifySensitivePath(filePath)) return true;
  // The app's OWN at-rest key/seed/vault files (audit-key, audit-key.enc,
  // secrets.salt, secrets.enc, master.*, auth.json). Derived from the ONE
  // canonical set in security/known-secrets.ts so the read-taint classifier
  // can't drift from the write-block / attachment-denylist. These basenames are
  // specific enough that matching them anywhere is not a taint-storm risk.
  // Kept here (not in the shared catalog) because each caller scopes it
  // differently (the file gate requires a `.lax` data-dir segment).
  if (isAppAtRestSecretBasename(base)) return true;
  // A worker's projected credentials: every file under the projection dirs,
  // judged by the same scoped rule the file gate refuses them with.
  if (isAppAtRestSecretUnderLax(filePath)) return true;

  return false;
}

// --- Egress-attachment sink: stricter than the read-taint predicate above ---
//
// `isSensitivePath` is the READ-TAINT predicate: reading a matching file taints
// the session. It is deliberately NARROW (anchored basenames / extensions /
// known cred-dir pairs) because over-flagging there causes taint storms —
// the app reads its own `.lax` data dir and routine `.enc`/key files constantly,
// and tainting on each would block every subsequent egress. The existing spec
// table even encodes that `.ssh/known_hosts`, `.ssh/*.pub`, etc. are NOT tainted.
//
// The email-attachment sink has the opposite risk profile: a file is read AND
// shipped off-box, so a miss is an exfiltration. Here we err toward blocking.
// This predicate is a SUPERSET of `isSensitivePath` plus whole-directory rules
// for the app's own secrets dir and common credential stores. It is used ONLY by
// the attachment guard (http-egress-guard.ts), never for read-taint.

// Directories whose entire contents are off-limits to attach. Any file at any
// depth inside one of these is sensitive for the attachment sink.
// `.lax` (the app's own secrets/vault dir) plus the canonical credential stores.
const ATTACHMENT_SENSITIVE_DIR_NAMES: ReadonlySet<string> = new Set([
  // NOTE: the LAX data dir (.lax / a relocated LAX_DATA_DIR) is intentionally
  // NOT here — it's handled by the laxBase rule below so the uploads/ and
  // workspace/ content-subdir carve-out applies in ONE place. Listing .lax here
  // too would short-circuit that carve-out and re-block user photos.
  ".gnupg", ".ssh", ".aws",
  // gcloud config dir holds ADC, legacy_credentials, db token stores — the whole
  // tree is off-limits as an attachment (stricter than read-taint, which only
  // flags the specific known stores to avoid tainting benign gcloud config).
  "gcloud",
  // sops age key dir + rclone config dir.
  "age", "rclone",
]);

// Basenames/extensions that signal an encrypted vault or key container and must
// never leave as an attachment. Supplements SENSITIVE_EXTENSIONS (.pem/.key/...).
const ATTACHMENT_SENSITIVE_EXTENSIONS: ReadonlyArray<string> = [".enc"];

// Inside `.ssh`, these are low-risk and may be attached (host fingerprints,
// public keys). Everything else under `.ssh` is a potential private key with an
// arbitrary filename, so it is blocked. NB: `.ssh/config` is intentionally NOT
// listed — `isSensitivePath` already flags it (DIR_SCOPED_FILES), and it can
// reference IdentityFile/ProxyCommand secrets, so blocking it is correct.
const SSH_BENIGN_BASENAMES: ReadonlySet<string> = new Set([
  "known_hosts", "known_hosts.old", "authorized_keys",
]);

/**
 * Stricter sensitive-path check for the egress-attachment sink (email_send
 * attachments, etc.). Returns true if attaching this file would ship credential
 * or secret material off-box.
 *
 * Superset of {@link isSensitivePath}, plus:
 *  - any file under `.ssh` / `.aws` / `.lax` / `.gnupg` (whole-dir), EXCEPT a
 *    short allowlist of benign `.ssh` files (`known_hosts`, `config`, `*.pub`);
 *  - the resolved LAX data dir basename, so a relocated `LAX_DATA_DIR` (a dir not
 *    literally named `.lax`) is still covered;
 *  - `.enc` containers (e.g. the `secrets.enc` vault).
 *
 * Segment-based matching, so `~/.lax/secrets.enc`, `/Users/x/.lax/secrets.enc`,
 * and a `LAX_DATA_DIR`-relocated dir all resolve identically — a leading `~`
 * does not need expansion to match a directory-name segment.
 */
export function isSensitiveAttachmentPath(filePath: string): boolean {
  if (!filePath) return false;
  // The narrow read-taint predicate already covers the anchored cases
  // (.env, id_rsa, *.pem, .aws/credentials, .gnupg/*, ...).
  if (isSensitivePath(filePath)) return true;
  // A dotenv template is an ordinary file to read. Sent away, one that turns
  // out to hold a real key cannot be taken back, so its text must be clean.
  if (isEnvTemplate(filePath)) return !isCleanText(filePath);

  const segs = pathSegments(filePath);
  if (segs.length === 0) return false;
  const segsLower = segs.map(s => s.toLowerCase());
  const base = segsLower[segsLower.length - 1];

  // Whole-directory rules. `.ssh` is handled separately (benign-file allowlist).
  for (const seg of segsLower) {
    if (seg === ".ssh") {
      if (base.endsWith(".pub")) return false;
      if (SSH_BENIGN_BASENAMES.has(base)) return false;
      return true;
    }
    if (ATTACHMENT_SENSITIVE_DIR_NAMES.has(seg)) return true;
  }

  // The LAX data dir holds the app's secrets (config.json's authToken, auth.json,
  // keypair, memory), so files under it are sensitive by default — EXCEPT two
  // content subdirs that exist to be USED and sent off-box: `uploads/` (photos a
  // paired device attached) and `workspace/` (media the agent generates). The
  // blanket rule was false-blocking those as "sensitive attachments", which
  // bricked generate_video-from-a-photo and sending an image over WhatsApp/
  // Telegram. Specific secret files anywhere (auth.json, *.pem, secrets.enc) are
  // still caught by isSensitivePath above + the attachment byte-scan, so
  // exempting these two dirs loses no real coverage.
  const laxBase = pathSegments(getLaxDir()).pop()?.toLowerCase();
  const laxIdx = laxBase ? segsLower.indexOf(laxBase) : -1;
  if (laxIdx >= 0) {
    const sub = segsLower[laxIdx + 1];
    if (sub !== "uploads" && sub !== "workspace") return true;
  }

  // Encrypted vault containers (e.g. secrets.enc).
  for (const ext of ATTACHMENT_SENSITIVE_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }

  return false;
}

/**
 * Is this file, on disk, a credential: by its path ({@link
 * isSensitiveAttachmentPath}) or by secret-shaped text in its head? The same
 * two legs the egress guard's attachment check runs before a file leaves the
 * machine (tools/http-egress-guard.ts checkAttachmentPaths), so "what is a
 * credential file" has one answer whether the file is being sent or copied
 * aside for an undo (autonomy/rollback.ts). A binary file is judged by its
 * path alone: its bytes decoded as text are noise the entropy pass would flag.
 * A path with nothing readable behind it is judged by its path alone too.
 */
export function isCredentialShapedFile(filePath: string): boolean {
  if (isSensitiveAttachmentPath(filePath)) return true;
  try {
    if (!statSync(filePath).isFile()) return false;
    const buf = readFileSync(filePath);
    const head = buf.length > SECRET_SCAN_CAP ? buf.subarray(0, SECRET_SCAN_CAP) : buf;
    return !containsNulByte(head) && secretsWithEffect(head.toString("utf-8"), "seal:undo-copy").length > 0;
  } catch {
    return false; /* unreadable or gone: nothing in it to judge */
  }
}

// Max bytes scanned for secrets. Larger inputs are sliced; missed taint on a
// >256KB response is acceptable (rare) and bounded scan keeps the regex pass
// cheap on huge stdout dumps. Shared with the value masker (secret-values.ts)
// so detection and masking cover the same head of a large output.
export const SECRET_SCAN_CAP = 256 * 1024;

/** `kinds` name what was found; `structured` is the answer for the effect asked about. */
export interface DetectedSecrets { matched: boolean; kinds: string[]; structured: boolean }

/**
 * Scan text (bash stdout, http response body, web fetch body) for secret-shaped
 * substrings. Returns `kinds` (canonical pattern names) only — NEVER the matched
 * value, so logging the result can't leak the secret. `kinds` is informational
 * (taint-target label / log line); no downstream logic keys on specific strings.
 *
 * A pure adapter over the canonical scanForSecrets (security/secret-scanner.ts):
 * taint, redaction and the http egress guard share ONE catalog
 * (credential-patterns.ts) so they can never drift on "what is a secret". The
 * former supplemental set (Google/OpenAI-scoped keys, JWTs, bare PEM markers)
 * now lives in that catalog.
 *
 * Caller responsibility: if `matched` is true, call recordSensitiveRead with
 * source "secret" to taint the session.
 */
export function detectSecretsInOutput(text: string, effect: SecretEffect = "refuse:tainted-command"): DetectedSecrets {
  if (!text || typeof text !== "string") return { matched: false, kinds: [], structured: false };
  const slice = text.length > SECRET_SCAN_CAP ? text.slice(0, SECRET_SCAN_CAP) : text;
  const kinds = new Set<string>();
  let structured = false;

  for (const m of scanForSecrets(slice).matches) {
    kinds.add(m.pattern);
    // `structured` = some finding has the effect the caller is about to have
    // (evidence.ts): a real credential SHAPE does. The high-entropy pass is a
    // deliberately-loose catch-all that also fires on long camelCase
    // identifiers and hashes in ordinary source, so a caller that gates a heavy
    // response keys on `structured`, not `matched`, and a coincidental
    // identifier can't brick a benign read.
    if (hasSecretEffect(m, effect)) structured = true;
  }

  return { matched: kinds.size > 0, kinds: [...kinds], structured };
}

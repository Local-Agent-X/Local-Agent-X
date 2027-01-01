/**
 * Known-secret-value registry.
 *
 * The strongest possible secret-egress check is matching the user's ACTUAL
 * stored secret values leaving the box — you KNOW your secrets, so match THEM,
 * not "things that look secret-ish." Near-zero false positives, and (combined
 * with the scanner's decode/normalize views) un-evadable by obfuscation.
 *
 * This module owns the registry + its shape gate so BOTH sanitize.ts (which
 * redacts known values from outbound external content) and secret-scanner.ts
 * (which detects them so the egress guard BLOCKS and the taint path TAINTS) can
 * share ONE source of truth without an import cycle: secret-scanner.ts already
 * imports sanitize.ts, so the registry can't live in sanitize.ts without the
 * scanner reaching across that boundary — it lives here instead, a leaf module
 * neither side depends on transitively.
 *
 * SECURITY: never log, echo, or otherwise emit the registered values.
 */

import { hasSecretEffect, type SecretEvidence } from "./evidence.js";
import { renderingsOf, replaceStanding, standsIn } from "./secret-renderings.js";

// ── App-owned at-rest secret/key/seed files ──────────────────────────────
//
// The basenames of the key/seed/vault files THIS app persists under
// getLaxDir(). They are the strongest possible "is this a secret file" signal
// for our OWN files: we KNOW exactly what we write, so we match THOSE basenames
// rather than guessing. This is the ONE canonical enumeration — the read-taint
// classifier (data-lineage/paths.ts isSensitivePath / extractSensitivePaths…),
// the file-access read gate + write block (file-access.ts SENSITIVE_PATTERNS /
// coreProtectedFiles) ALL derive from it so they can never drift apart and
// leave one of our own key files read-untainted or write-unprotected again.
//
// Lives here (a security/ leaf module both detection-layer consumers already
// import, with no dependency on app-runtime) to avoid the layering inversion of
// the detection layer reaching up into audit-signing.ts. A build-time assertion
// (see the keychain/audit tests) pins this set to what the writer modules
// (audit-signing.ts, keychain.ts) actually persist, so a NEW writer that adds a
// key/seed file fails CI until its basename is enrolled here.
//
// SECURITY: enrollment is the gate — adding a writer without adding its
// basename here means that file is neither tainted on read nor write-protected.
export const APP_AT_REST_SECRET_BASENAMES: ReadonlySet<string> = new Set([
  // audit-signing.ts — the HMAC audit seed (legacy plaintext + sealed forms).
  "audit-key",
  "audit-key.enc",
  // keychain.ts — file-fallback salt + the secrets vault + DPAPI/file master keys.
  "secrets.salt",
  "secrets.enc",
  "master.dpapi",
  "master.key",
  // OAuth/credential tokens persisted under the data dir — the generic
  // envelope and the per-provider ones (secrets-crypto.ts
  // MASTER_KEY_DEPENDENT_BASENAMES), sealed under the same master key.
  "auth.json",
  "anthropic-auth.json",
  "xai-auth.json",
  // mcp-serve/cert.ts — the private key of the certificate this machine
  // serves its agent to the home network with: whoever reads it can pose as
  // this machine to every machine paired with it.
  "mcp-serve-key.pem",
  // threat/canary-store.ts — the tokens whose appearance in a reply or an
  // outbound payload proves the agent's instructions leaked. An agent that
  // could rewrite them would choose what the tripwire watches for.
  "prompt-canaries.json",
]);

/**
 * Whether `basename` is one of the app's own at-rest secret/key/seed files
 * (case-insensitive). Pass a bare basename, not a full path.
 */
export function isAppAtRestSecretBasename(basename: string): boolean {
  if (!basename) return false;
  return APP_AT_REST_SECRET_BASENAMES.has(basename.toLowerCase());
}

// The directories the app projects a worker's credentials into, as plaintext
// files the worker needs: the per-op root under the data dir
// (`<laxDir>/cr/<op>/secrets/`, written by canonical-loop/
// container-runtime-projection.ts, which imports these names) and its mount
// inside the container. Every file under either is secret material — the
// provider key, the audit seed, the bootstrap — whatever it is called, so the
// gate matches the directory, not a basename list a new file could miss.
export const PROJECTION_ROOT_DIRNAME = "cr";
export const PROJECTION_SECRETS_DIRNAME = "secrets";
export const CONTAINER_SECRETS_MOUNT = "/run/lax-secrets";

/** Whether `rel`, a path's lowercased segments BELOW the data dir, names a
 *  file under a projection's secrets dir: `cr/<op>/secrets/<file>`. */
export function isProjectedSecretsRelPath(rel: readonly string[]): boolean {
  return rel.length > 3 && rel[0] === PROJECTION_ROOT_DIRNAME && rel[2] === PROJECTION_SECRETS_DIRNAME;
}

/** Whether `segments`, an absolute path's segments, names a file under the
 *  container's secrets mount. */
export function isContainerSecretsMountPath(segments: readonly string[]): boolean {
  const mount = CONTAINER_SECRETS_MOUNT.split("/").filter(Boolean);
  return segments.length > mount.length && mount.every((s, i) => segments[i]?.toLowerCase() === s);
}

// In-memory registry of secret plaintext values to detect/scrub from any
// content heading off-box, each with who vouches for it. A vault entry
// registers under its own source (`vault:<name>`) and withdraws it when the
// entry is deleted or its value replaced — the user retracting "this is a
// secret". A credential the app itself holds (its operator token, a worker's
// provider key) registers under a source of its own too, and a value read from
// a project's dotenv file under that file's (envSecretSource). Only one masked
// out of tool output registers as `seen`: a value nobody vouches for, which may
// be a guess, so `write` accepts it in a file and the user may use one they
// typed. A holder that leaves the source out gives its secret that weaker
// standing; held-secret-sources.test.ts fails on one. While it is here a value
// is a secret in every channel and every session, and it leaves only when no
// source still vouches for it: a `seen` one, never, until the app restarts.
const SEEN = "seen";
/** What only a masker's guess took for a secret: `seen` in all but that the user may
 *  say it is none (tool-execution/pasted-secret-gate.ts). */
export const GUESSED_SOURCE = "guessed";
const REGISTERED = new Map<string, Set<string>>();
/** The same claims by who makes them. */
const BY_SOURCE = new Map<string, Set<string>>();

// ── Which values could be in this text? ──
// The registry grows all day (every value masked out of tool output joins it)
// and redaction runs on every log line, so its cost must not follow the
// registry's size. Every rendering of every value is filed under its first four
// characters; one pass over the text looks up each four in turn, and only the
// values found there are matched for real.
const HEAD = 4;
const VALUES_BY_HEAD = new Map<number, Set<string>>();
/** How many heads there are, by the head folded to 16 bits: nearly every lookup
 *  stops at a zero here. */
const headsFolded = new Uint32Array(1 << 16);

/** ASCII case folded, because an escape's hex digits match in either case. */
function headAt(text: string, at: number): number {
  let head = 0;
  for (let i = at; i < at + HEAD; i++) {
    const code = text.charCodeAt(i);
    head = (Math.imul(head, 31) + (code >= 65 && code <= 90 ? code + 32 : code)) | 0;
  }
  return head;
}

const folded = (head: number): number => (head ^ (head >>> 16)) & 0xffff;

/** The heads of every rendering of `value`. Four characters of a rendering come
 *  from the value's first four at most, and from a fifth where the fourth is half
 *  of a surrogate pair, so a long value is not rendered whole. */
function headsOf(value: string): Set<number> {
  return new Set(renderingsOf(value.slice(0, HEAD + 1)).map((rendering) => headAt(rendering, 0)));
}

function fileUnderHeads(value: string): void {
  for (const head of headsOf(value)) {
    const values = VALUES_BY_HEAD.get(head);
    if (values) { values.add(value); continue; }
    VALUES_BY_HEAD.set(head, new Set([value]));
    headsFolded[folded(head)]++;
  }
}

function removeFromHeads(value: string): void {
  for (const head of headsOf(value)) {
    const values = VALUES_BY_HEAD.get(head);
    if (!values?.delete(value) || values.size > 0) continue;
    VALUES_BY_HEAD.delete(head);
    headsFolded[folded(head)]--;
  }
}

/** The registered values whose first characters stand somewhere in `text`, longest first. */
function possiblyIn(text: string): string[] {
  const found = new Set<string>();
  for (let i = 0; i + HEAD <= text.length; i++) {
    const head = headAt(text, i);
    if (headsFolded[folded(head)] === 0) continue;
    for (const value of VALUES_BY_HEAD.get(head) ?? []) found.add(value);
  }
  return [...found].sort((a, b) => b.length - a.length);
}

/**
 * Gate the registry to plausibly-secret values only.
 *
 * WHY: matching does an unanchored substring check, so registering a short or
 * purely-numeric value (a port like "47831", a 4-digit PIN, a record id) would
 * clobber/flag every benign occurrence of that substring in later output
 * ("listening on 47831" → flagged). Real secrets (API keys, tokens, passwords)
 * are long and mixed, so they sail through this gate.
 *
 * We only TIGHTEN the registration input and deliberately do NOT weaken the
 * matcher (no word boundaries; a genuine secret embedded in a larger token must
 * still be caught).
 */
// An email address names an account; it is not a credential. A login email
// sits in the vault beside its password, and registering it refused the agent
// typing the user's own address into a login form (2026-10-04). Addresses only:
// a URL can be the credential itself (a webhook URL), so URLs stay registered.
const EMAIL_ADDRESS_RE = /^[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}$/i;

export function isEmailAddress(value: string): boolean {
  return EMAIL_ADDRESS_RE.test(value.trim());
}

export function isSecretShaped(value: string): boolean {
  if (value.length < 6) return false; // too short to be a real secret (port/PIN guard)
  if (/^\d+$/.test(value)) return false; // purely numeric → ports, PINs, ids
  const distinct = new Set(value).size;
  if (distinct < 4) return false; // low entropy (e.g. "aaaaaaaa", "abababab")
  return true;
}

/** Register a plaintext value to detect/redact from any outgoing content.
 *  `source` names who vouches for it (see REGISTERED); omitted, it is `seen`. */
export function registerRedactedSecretValue(value: string, source = SEEN): void {
  if (value && isSecretShaped(value) && !isEmailAddress(value)) {
    const sources = REGISTERED.get(value);
    if (sources) sources.add(source);
    else {
      REGISTERED.set(value, new Set([source]));
      fileUnderHeads(value);
    }
    BY_SOURCE.set(source, (BY_SOURCE.get(source) ?? new Set<string>()).add(value));
  }
}

/** Withdraw one source's claim on a value; the value stays registered while
 *  any other source still vouches for it. */
export function unregisterRedactedSecretValue(value: string, source = SEEN): void {
  const sources = REGISTERED.get(value);
  if (!sources) return;
  sources.delete(source);
  const own = BY_SOURCE.get(source);
  own?.delete(value);
  if (own?.size === 0) BY_SOURCE.delete(source);
  if (sources.size > 0) return;
  REGISTERED.delete(value);
  removeFromHeads(value);
}

/** Is `value` one the vault or the app holds? Not one an output only showed
 *  (`seen`), nor one read from a project's dotenv file ({@link envSecretSource}). */
export function isHeldSecret(value: string): boolean {
  return REGISTERED.has(value) && knownEvidence(value) === "held";
}

const ENV_SOURCE = "env:";
const isHolder = (source: string): boolean => source !== SEEN && source !== GUESSED_SOURCE && !source.startsWith(ENV_SOURCE);

/** What is known of a registered value, by the strongest of those who vouch for it. */
export function knownEvidence(value: string): Extract<SecretEvidence, "held" | "sourced" | "seen" | "guessed"> {
  const sources = [...(REGISTERED.get(value) ?? [])];
  if (sources.some(isHolder)) return "held";
  if (sources.some((source) => source.startsWith(ENV_SOURCE))) return "sourced";
  return sources.length > 0 && sources.every((source) => source === GUESSED_SOURCE) ? "guessed" : "seen";
}

/**
 * The source of a credential hidden from a command's output, read from the file
 * at `path`. What it does, effect by effect: masked in every later result, a
 * file read included; refused in a request and on a command line, unless the
 * user typed it in this chat (user-given.ts, one rule for both); masked in
 * memory and transcripts; withdrawn when the file is next read, by a command or
 * a file tool, and no longer holds it or is gone. What it does not: refuse a write. The project's own file holds it
 * already, so it is not a vault's secret getting out. Which values have it is
 * env-secrets.ts's `remember`.
 */
export function envSecretSource(path: string): string {
  return `${ENV_SOURCE}${path}`;
}

/**
 * The source of a credential hidden from a command's output that no file read
 * on this machine holds: `git show HEAD:.env`, a path nobody could place. No
 * file's next reading can withdraw it, so it lasts as long as the chat it was
 * printed in: until that chat is erased or started over, or the app restarts.
 */
export function sessionOutputSource(sessionId: string): string {
  return `${ENV_SOURCE}printed in ${sessionId}`;
}

/** Withdraw what `source` registered and no longer vouches for: every value of
 *  its own not in `still`. */
export function keepOnlyFromSource(source: string, still: ReadonlySet<string>): void {
  for (const value of BY_SOURCE.get(source) ?? []) if (!still.has(value)) unregisterRedactedSecretValue(value, source);
}

/** The registered values that stand in `text`, byte for byte or JSON-escaped. */
export function knownSecretsIn(text: string): string[] {
  if (REGISTERED.size === 0) return [];
  return possiblyIn(text).filter((value) => standsIn(text, value));
}

/** Those of them somebody holds, or that `wanted` picks, each with who vouches
 *  for it: its holders, when it has any. */
export function heldSecretsIn(text: string, wanted: (value: string) => boolean = isHeldSecret): Array<{ value: string; sources: string[] }> {
  return knownSecretsIn(text).filter(wanted).map((value) => {
    const sources = [...REGISTERED.get(value)!];
    const holders = sources.filter(isHolder);
    return { value, sources: holders.length > 0 ? holders : sources };
  });
}

/** The source a credential the app holds outside the vault registers under. */
export function appSecretSource(name: string): string {
  return `app:${name}`;
}

const VAULT_SOURCE = "vault:";

/** The source a vault entry registers its value under. */
export function vaultSecretSource(name: string): string {
  return `${VAULT_SOURCE}${name}`;
}

/** The vault entry a source names, or null for a source that is not one. */
export function vaultNameOf(source: string): string | null {
  return source.startsWith(VAULT_SOURCE) ? source.slice(VAULT_SOURCE.length) : null;
}

/**
 * Snapshot the registered values, longest-first. Longest-first lets callers
 * match/redact the most specific value when one secret is a substring of
 * another, and de-dupe overlapping spans deterministically.
 */
export function knownSecretValues(): string[] {
  return [...REGISTERED.keys()].sort((a, b) => b.length - a.length);
}

/** Whether any known values are registered (cheap fast-path guard). */
export function hasKnownSecretValues(): boolean {
  return REGISTERED.size > 0;
}

/**
 * Redact all known secret values from a string. Safe to call on any content.
 *
 * The registry it reads is populated by browser_fill_from_secret / clipboard
 * writes AND proactively from the SecretsStore on load/add, so a value sitting
 * in a DOM input or echoed by a tool result can't leak back via snapshot,
 * extract, screenshot OCR, or any other tool result flowing through
 * wrapExternalContent.
 *
 * ENCODING: each value matches in plaintext AND in the JSON-escaped renderings
 * this codebase produces — layout_report writes non-ASCII, `<`, `>`, `[` and
 * control chars as \uXXXX, which a plaintext-only byte match sailed past. The
 * SCOPE note in secret-renderings.ts states what is NOT covered (base64, URL-encoding, HTML
 * entities — unreachable by substring matching).
 */
export function redactKnownSecrets(content: string, effect: "hide:known" | "hide:error-text" = "hide:known"): string {
  if (REGISTERED.size === 0) return content;
  // Longest-first so a value that is a substring of another redacts the most
  // specific match first.
  let out = content;
  for (const value of possiblyIn(content)) if (hasSecretEffect(knownEvidence(value), effect)) out = replaceStanding(out, value, "[REDACTED_SECRET]");
  return out;
}

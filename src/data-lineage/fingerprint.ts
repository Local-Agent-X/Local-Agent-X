/**
 * Data Lineage — content fingerprints (stateless)
 *
 * The privacy-preserving content-overlap primitive used by the taint registry:
 * SHA-256 hashes of normalized char-window shingles. No plaintext is ever
 * stored; a later egress check looks for the recorded hashes among a payload's
 * windows (fingerprint-search.ts) to prove which tainted bytes appear outbound.
 */

import { hash } from "node:crypto";
import { rememberKeys, SHINGLE_WIDTH, WindowKeys } from "./window-keys.js";

export type TaintSource = "sensitive_file" | "secret" | "memory" | "web" | "user_data";

export interface TaintEntry {
  source: TaintSource;
  target: string;     // file path, secret name, URL, etc.
  timestamp: number;
  runId: string;
  // Content fingerprints: SHA-256 hashes (truncated) of normalized content
  // shingles, captured at read time. Privacy-preserving — NO plaintext is
  // stored. They let a later egress check prove which tainted bytes appear in
  // an outbound payload (findTaintInPayload) WITHOUT keeping the raw content.
  // Empty when the read carried no content (3-arg back-compat call sites).
  fingerprints: string[];
  // COMPLETENESS GUARD (the core B+ safety property). true iff `fingerprints`
  // provably cover the ENTIRE recorded content — the shingling reached content
  // end BEFORE hitting the bounded fingerprint cap. false when the content was
  // too large to fully fingerprint (only a HEAD window is covered) OR carried no
  // fingerprintable content at all. An egress may be CLEARED (contribute to
  // blocked:false) ONLY by an entry that is both fingerprinted AND complete: for
  // an incomplete entry, "payload does not overlap the fingerprints" proves only
  // that the covered HEAD is absent, NOT that the unfingerprinted tail is — so
  // such an entry keeps the hard presence-floor block regardless of payload.
  complete: boolean;
  // Set on the host for an entry a container worker forwarded over the relay
  // (taint.ts setForwardedSessionTaint). A container's next full-state delta
  // replaces only these; what the host itself recorded under the session —
  // the parent's taint inherited at bind, a recovery replay — survives.
  // propagateTaint copies entries field by field, so a copy is the host's own.
  forwarded?: true;
  // The pre-execute floor a content-less entry belongs to (one id per call,
  // sensitive-read-taint.ts). Only that call's delivery may retract it or
  // supersede it with content: two pipelines reading the same path under one
  // session id used to retract each other's floors by (source, target) alone.
  floorId?: string;
  // A floor whose call is still running: no byte of it has reached the model.
  // Gone once that call has answered (taint.ts settleProvisionalTaint).
  arriving?: true;
}

/** Result of fingerprinting a piece of content: the shingle hashes plus whether
 *  they cover the WHOLE content (see TaintEntry.complete). */
export interface FingerprintResult {
  fingerprints: string[];
  complete: boolean;
}

// ── Content fingerprints ───────────────────────────────────────────────────
//
// A fingerprint is the SHA-256 of a normalized content SHINGLE (a fixed-length
// window of the content). Overlapping shingles mean a CHUNK of the sensitive
// content — not just the whole blob — can be detected in a payload, even after
// it's been sliced, reflowed, or partially quoted. We never store plaintext;
// only the hashes, capped per entry. Matching is exact-hash, so a hit is a real
// content overlap (near-zero false positives) — random text won't collide.

// Step between shingle starts. < width so windows overlap (a chunk that doesn't
// align to a window boundary still shares one). 8 keeps the count bounded.
const SHINGLE_STEP = 8;
// Coverage: an entry is fingerprinted over its whole content up to
// MAX_FINGERPRINT_CONTENT, so a key's tail is as visible as its head and an
// unrelated payload can be proven clean. Until 2026-10-01 sensitive reads were
// covered for their first 1 KB only, which marked every larger file
// "incomplete" and turned every later outbound call into a deny on the label
// alone. Content past the cap is still marked INCOMPLETE and stays unclearable.
//
// The per-entry fingerprint cap is derived from the coverage budget inside
// computeFingerprints (fingerprintsCovering). Hitting it before content end
// means the content was too large to fully cover → incomplete.
//
// Hard cap on the raw characters of RECORDED content that are fingerprinted.
// It holds the longest result a model is shown (MAX_DELIVERED_RESULT_CHARS in
// context-manager/tool-result-cap.ts) and the address a search result is
// recorded under, so a delivered page is always covered whole. Longer content
// is truncated, and a truncated content can NEVER be complete. At the cap an
// entry is ~12,300 hashes, about 0.5 MB.
export const MAX_FINGERPRINT_CONTENT = 96 * 1024;

/** Enough sparse (step-SHINGLE_STEP) windows to span `chars`, +1 for the tail window. */
const fingerprintsCovering = (chars: number): number => Math.ceil(chars / SHINGLE_STEP) + 1;

/** The most fingerprints one entry can hold: content at the cap that lowercasing
 *  doubled (it turns "İ" into two characters, and no character into more). */
export const MAX_ENTRY_FINGERPRINTS = fingerprintsCovering(2 * MAX_FINGERPRINT_CONTENT);
// Truncated digest length (hex chars). 16 hex = 64 bits — collision-safe for the
// handful of shingles we store while halving memory vs a full digest.
const FP_DIGEST_HEX = 16;

// Collapse whitespace runs so reflowed/indented copies of the same bytes still
// hash equal; lowercase for case-insensitive overlap on prose-y content. Applied
// to BOTH the recorded content and the payload views before shingling.
export function normalizeForFingerprint(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** One window's digest, for comparing. */
export function windowDigest(window: string): string {
  return hash("sha256", window).slice(0, FP_DIGEST_HEX);
}

/** The same digest, for keeping. Cut as bytes: a slice of the hex text would
 *  keep the whole digest alive behind every stored fingerprint. */
function storedDigest(window: string): string {
  return hash("sha256", window, "buffer").toString("hex", 0, FP_DIGEST_HEX / 2);
}

// Shingle `norm` into window hashes at SHINGLE_STEP, plus the window that ends at
// its last character, capped at `max` DISTINCT hashes. Also reports `complete`:
// whether shingling reached content end BEFORE the cap became the limiter.
// `complete:false` means a full additional window still fit when the cap was
// reached — i.e. content beyond the covered region is NOT fingerprinted.
// (Highly repetitive content whose distinct-hash count never reaches the cap is
// `complete:true` — one hash genuinely covers every identical window, so the
// whole content IS provably covered.)
function shingleHashes(norm: string, max: number): FingerprintResult {
  const seen = new Set<string>();
  const fingerprints: string[] = [];
  const keys: number[] = [];
  const windowKeys = new WindowKeys();
  const last = norm.length - SHINGLE_WIDTH;
  let complete = true;
  for (let end = 0; end < norm.length; end++) {
    const key = windowKeys.advance(norm, end);
    const start = end - SHINGLE_WIDTH + 1;
    if (start < 0 || (start % SHINGLE_STEP !== 0 && start !== last)) continue;
    // A full window still fits here but the budget is spent → the tail from this
    // position on is uncovered → incomplete.
    if (seen.size >= max) { complete = false; break; }
    const digest = storedDigest(norm.slice(start, start + SHINGLE_WIDTH));
    if (seen.has(digest)) continue;
    seen.add(digest);
    fingerprints.push(digest);
    keys.push(key);
  }
  rememberKeys(fingerprints, keys);
  return { fingerprints, complete };
}

/**
 * Compute content fingerprints for sensitive content: hashes of normalized
 * char-window shingles at SHINGLE_STEP (sparse — keeps the stored set bounded by
 * MAX_FINGERPRINTS), plus a `complete` flag stating whether those shingles cover
 * the WHOLE content. Returns `{ fingerprints: [], complete: false }` for
 * empty/too-short content (nothing a single window could cover) so a short read
 * just records provenance, not a fingerprint that could over-match — and, being
 * incomplete, it keeps the presence floor rather than clearing egress.
 *
 * `coverageChars` widens the completeness budget for a registry whose entries
 * are worth more memory than a secret read's: the external-content registry
 * (external.ts) must fully cover a delivered page for a memory fact to be
 * provably free of it, and a page is far longer than a config line. The raw
 * content cap (MAX_FINGERPRINT_CONTENT) still bounds every caller. The budget
 * counts raw characters: the few that lowercasing adds ("İ" becomes two) are
 * allowed on top, so they cannot make content within the cap incomplete.
 *
 * Alignment note: the RECORDED side is sparse (bounded memory); the PAYLOAD side
 * is read DENSE (step 1, see fingerprint-search.ts) so any recorded window that
 * is actually present in a payload is found regardless of where the chunk sits —
 * only one side needs step-1 to guarantee detection of a substring overlap.
 */
export function computeFingerprints(content: string, coverageChars = MAX_FINGERPRINT_CONTENT): FingerprintResult {
  if (!content) return { fingerprints: [], complete: false };
  const truncatedByContentCap = content.length > MAX_FINGERPRINT_CONTENT;
  const sliced = truncatedByContentCap ? content.slice(0, MAX_FINGERPRINT_CONTENT) : content;
  const norm = normalizeForFingerprint(sliced);
  // Sub-window content yields NO fingerprints, so it can never produce overlap
  // evidence AND can never prove itself absent from a payload → NOT complete
  // (unclearable, keeps the presence floor). Conservative by construction.
  if (norm.length < SHINGLE_WIDTH) return { fingerprints: [], complete: false };
  const addedByLowercasing = Math.max(0, norm.length - sliced.length);
  const { fingerprints, complete } = shingleHashes(norm, fingerprintsCovering(Math.min(coverageChars, MAX_FINGERPRINT_CONTENT) + addedByLowercasing));
  // A content truncated by the raw-byte cap can never be complete, regardless of
  // whether the (truncated) shingling happened to reach its own end.
  return { fingerprints, complete: complete && !truncatedByContentCap };
}

/**
 * The fingerprint of `view`'s first window, or none when it is too short to hold
 * one. For a caller that must know whether a text can be judged at all: "no
 * overlap" says nothing about a text with no window. What a text carries is
 * asked of findTaintInEntries (payload-overlap.ts), which reads all of it.
 */
export function payloadFingerprints(view: string): Set<string> {
  // The head answers for almost every text; the whole is read only when the
  // head is nearly all whitespace.
  for (const text of [view.slice(0, 1024), view]) {
    const norm = normalizeForFingerprint(text);
    if (norm.length >= SHINGLE_WIDTH) return new Set([windowDigest(norm.slice(0, SHINGLE_WIDTH))]);
  }
  return new Set();
}

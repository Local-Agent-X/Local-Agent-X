/**
 * Secret scanner — unicode-normalization view + known-secret-value detection.
 *
 * The char-by-char normalized-view builder (homoglyph fold + control/zero-width
 * strip + NFKC/NFKD + combining-mark strip + category-Cf format-char strip, with
 * an output→source index map) and
 * the two passes that consume it: the normalized-view credential pass and the
 * known-secret-value pass. The known-value pass reads the decode engine's peel
 * (peelEncodedRuns, the one per scan) so it can't drift from the catalog pass on
 * encoding handling.
 */

import { CREDENTIAL_PATTERNS, catalogMatches, isVendorsKey } from "./credential-patterns.js";
import { INSIDE_WORD } from "./inside-word.js";
import { normalizeHomoglyphs, stripControlChars } from "../../sanitize.js";
import { restsAlsoOn, type SecretEvidence } from "./evidence.js";
import { knownEvidence, knownSecretValues, hasKnownSecretValues } from "./known-secrets.js";
import {
  type SecretMatch,
  type PeeledRun,
  disguisedEvidence,
  maskSecret,
  uninspectedMatch,
} from "./secret-decode-engine.js";

// Build the normalized view char-by-char so every output position maps back to
// the source index: homoglyph substitution + control/zero-width stripping
// (reusing sanitize.ts), then NFKC — the same canonical fold checkMemoryTaint
// applies, which collapses fullwidth/compatibility homoglyphs to their ASCII
// form. Stripping deletes chars and NFKC can expand one char into several, so
// indices don't line up with the original; the per-output-char map (outToOrig)
// lets callers emit a span over the real offending run. Shared by the
// credential-pattern normalized pass and the known-value normalized pass so the
// (potentially expensive) fold + index map is built once per scan.
// Combining marks of EVERY Unicode block, not just the basic Combining
// Diacritical block (U+0300–U+036F). An attacker can interleave a mark after
// every secret character ("s" + U+0301 + "k" + U+0301 + …); NFKC only composes
// base+mark where a precomposed form exists, so the bare ASCII run never
// re-forms and every pass misses it. Narrowing the strip to one block let a
// mark from any OTHER Mn block survive (U+0951 Devanagari, U+1DC0 Combining
// Diacritical Supplement, U+20D0 Combining Diacritical for Symbols, U+FE20
// Combining Half Marks, U+05B0 Hebrew, U+064B Arabic, …). `\p{Mn}` (nonspacing)
// plus `\p{Me}` (enclosing) covers every combining-mark block. We NFKD-decompose
// first so a precomposed `é` splits into `e`+U+0301 and the mark is stripped —
// legit accented prose (café, naïve, Zürich) folds to its bare ASCII form, which
// is detection-only and trips no credential/known-value pattern (verified no FP).
// SCOPED TO THE SCANNER VIEW — user-facing rendering (sanitize.ts) is unchanged.
const COMBINING_MARKS_RE = /[\p{Mn}\p{Me}]/gu;
// EVERY Unicode category-Cf (format) char, stripped from the SCANNER view only.
// stripControlChars (sanitize.ts) drops a fixed INVISIBLE_CHARS list, but the
// bidi format controls (U+202A–202E, U+2066–2069) are NFKC-stable and were NOT
// in that list — an attacker could interleave U+202E between every secret char
// and the bare run never re-forms contiguous, so the catalog, normalized-view,
// AND known-value passes all missed it (and http-egress-guard then allowed
// egress; a receiver that strips \p{Cf} recovers the live key). \p{Cf} covers
// the bidi controls, every zero-width char, soft hyphen, BOM, etc. in one rule,
// so no future Cf char can re-open this gap. Over-stripping is CORRECT here:
// this is the detection-only scanner view, and a folded Cf char trips no
// credential/known-value pattern (legit ZWJ-emoji / Arabic format chars only
// matter for DISPLAY, which sanitize.ts owns and we don't touch). Additive over
// the Mn/Me strip and the NFKC/NFKD fold.
const FORMAT_CHARS_RE = /\p{Cf}/gu;

/** What one character folds to, "" when it is dropped.
 *
 *  NFKC folds fullwidth/compatibility homoglyphs; NFKD then re-splits any
 *  base+mark and we drop the marks, then we drop every category-Cf format
 *  char (bidi controls, zero-width, soft hyphen, BOM), so an interleaved-
 *  diacritic OR bidi-interleaved secret collapses to the detectable bare run.
 *  A char that IS only a combining mark or a format char folds to "". */
function foldChar(ch: string): string {
  if (stripControlChars(ch) === "") return ""; // control / zero-width
  return normalizeHomoglyphs(ch)
    .normalize("NFKC")
    .normalize("NFKD")
    .replace(COMBINING_MARKS_RE, "")
    .replace(FORMAT_CHARS_RE, "");
}

/** The fold of each of the 65,536 characters, kept from the first time it is met:
 *  folding each one anew was most of a scan's time, and of a scan of bytes read as
 *  letters of two, which are of every script, nearly all of it. */
const folds: Array<string | undefined> = new Array(0x10000).fill(undefined);

function foldAt(text: string, i: number): string {
  return folds[text.charCodeAt(i)] ??= foldChar(text[i]);
}

export function buildNormalizedView(text: string): { normalized: string; outToOrig: number[] } {
  let normalized = "";
  const outToOrig: number[] = []; // normalized char index → original text index
  for (let i = 0; i < text.length; i++) {
    // A dropped char folds to "": no output index, so it is not in the map.
    const folded = foldAt(text, i);
    for (let k = 0; k < folded.length; k++) outToOrig.push(i);
    normalized += folded;
  }
  return { normalized, outToOrig };
}

/**
 * Detect secrets visible only after unicode normalization, using the prebuilt
 * normalized view. Spans are mapped back to the original text so redaction
 * removes the real offending run. Additive over raw matches.
 */
export function scanNormalizedView(
  text: string,
  rawMatches: SecretMatch[],
  view: { normalized: string; outToOrig: number[] }
): SecretMatch[] {
  const { normalized, outToOrig } = view;
  if (normalized === text) return [];

  const out: SecretMatch[] = [];
  for (const pattern of [...CREDENTIAL_PATTERNS, ...INSIDE_WORD]) {
    for (const match of catalogMatches(pattern, normalized)) {
      const evidence = disguisedEvidence(pattern, match);
      const ns = match.index;
      const ne = match.index + match[0].length;
      const origStart = outToOrig[ns] ?? ns;
      const origEnd = ne - 1 < outToOrig.length
        ? (outToOrig[ne - 1] ?? ne - 1) + 1
        : text.length;
      // Skip if this span is already covered by a raw match (additive only).
      // A label's guess over it does not speak for a key it did not recognise.
      const covering = rawMatches.filter(r => r.startIndex <= origStart && r.endIndex >= origEnd);
      if (covering.length > 0) {
        if (isVendorsKey(pattern.evidence) && covering.every((r) => r.evidence === "label" || r.evidence === "connection")) {
          for (const r of covering) restsAlsoOn(r, [evidence]);
        }
        continue;
      }
      const value = match[1] || match[0];
      out.push({
        type: "obfuscated",
        evidence,
        pattern: `${pattern.name} (unicode)`,
        value: value.slice(0, 20) + (value.length > 20 ? "..." : ""),
        masked: maskSecret(value),
        startIndex: origStart,
        endIndex: origEnd,
      });
    }
  }
  return out;
}

// ── Known-secret-value detection ───────────────────────────────────────────
//
// The egress check with the fewest false positives is matching the user's
// ACTUAL stored secret values (registered from the SecretsStore) — not "looks
// secret-ish." A registered value (or its encoded/normalized form) appearing in
// an outbound payload makes the scan NOT clean even when it matches no pattern,
// so the egress guard BLOCKS and the taint path TAINTS. Spans always point at
// the real offending bytes in `text` so redactSecrets strips something real.

/** Find every occurrence of `needle` in `hay`, returning [start,end) spans. */
function findAllSpans(hay: string, needle: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  if (!needle) return spans;
  let from = 0;
  for (;;) {
    const idx = hay.indexOf(needle, from);
    if (idx === -1) break;
    spans.push({ start: idx, end: idx + needle.length });
    from = idx + needle.length;
  }
  return spans;
}

function knownValueMatch(start: number, end: number, pattern: string, evidence: SecretEvidence): SecretMatch {
  // Never echo the value: mask is fixed and `value` is empty so the literal
  // secret can't leak through a logged SecretMatch.
  return {
    type: "known-secret-value",
    evidence,
    pattern,
    value: "",
    masked: "***",
    startIndex: start,
    endIndex: end,
  };
}

/** An encoded run that hides several values answers for the strongest. */
const STRONGEST_FIRST = ["held", "sourced", "seen", "guessed", "page-held"] as const;

/**
 * Detect any registered known secret value in `text` — raw, in a decoded
 * encoded-run, or in the normalized view — reusing the SAME decode/normalize
 * machinery the credential passes use. Values are gated by isSecretShaped at
 * registration time, so short/low-entropy values never reach here (no FP).
 * An encoded run the peel could not cover is an uninspected match: this pass
 * is the known-value egress BLOCK, and it must not pass what it never saw.
 *
 * `held` scopes the pass to the given values instead of the registry (a
 * page's own cookies for one evaluate result); the caller gates those the
 * same way. `pattern` names the match for the masker's note.
 */
export function scanKnownValues(
  text: string,
  view: { normalized: string; outToOrig: number[] },
  peeled: readonly PeeledRun[],
  held?: readonly string[],
  pattern = "Known Secret Value",
): SecretMatch[] {
  if (held ? held.length === 0 : !hasKnownSecretValues()) return [];
  const values = held ? [...held].sort((a, b) => b.length - a.length) : knownSecretValues(); // longest-first
  const evidenceOf = (value: string) => (held ? "page-held" as const : knownEvidence(value));
  const out: SecretMatch[] = [];

  // 1) Raw occurrences.
  for (const v of values) {
    for (const s of findAllSpans(text, v)) out.push(knownValueMatch(s.start, s.end, pattern, evidenceOf(v)));
  }

  // 2) Encoded views: a value hidden inside a base64/hex/percent run. Attribute
  //    to the ORIGINAL encoded blob so redaction removes the whole thing.
  //    C3-8: reads the SAME peel as scanEncodedViews (every layer) — this pass
  //    once did a single decode while the catalog pass decoded an inner layer,
  //    so base64(base64(known)) leaked.
  for (const p of peeled) {
    // A value sitting raw inside the run (a cookie with one `%3A`, which
    // makes the whole line a percent run) is the raw pass's span, not a
    // reason to attribute the entire run.
    const inside = values.filter((v) => !p.run.includes(v) && p.views.some((d) => d.includes(v))).map(evidenceOf);
    if (inside.length > 0) {
      out.push(knownValueMatch(p.index, p.index + p.run.length, pattern, STRONGEST_FIRST.find((e) => inside.includes(e))!));
    } else if (!p.complete) {
      out.push(uninspectedMatch(p));
    }
  }

  // 3) Normalized view: a value split/disguised by homoglyphs or zero-width
  //    chars. Map the normalized span back to the source bytes.
  const { normalized, outToOrig } = view;
  if (normalized !== text) {
    for (const v of values) {
      for (const s of findAllSpans(normalized, v)) {
        const origStart = outToOrig[s.start] ?? s.start;
        const origEnd =
          s.end - 1 < outToOrig.length ? (outToOrig[s.end - 1] ?? s.end - 1) + 1 : text.length;
        out.push(knownValueMatch(origStart, origEnd, pattern, evidenceOf(v)));
      }
    }
  }

  return out;
}

/**
 * Secrets Auto-Detection
 *
 * Scans outbound text for API key patterns, credentials,
 * and other secrets before they leave the system.
 *
 * The pattern catalog is NOT defined here — it lives in the canonical
 * credential-patterns.ts (CREDENTIAL_PATTERNS) so the inline redactor and
 * this position-aware scanner can never drift. Add new shapes there.
 *
 * The decode/normalize evasion engine (ReDoS bounds + decode peel) lives in
 * secret-decode-engine.ts; the normalized-view + known-value passes live in
 * secret-normalize.ts. This file is the scan driver and the stable barrel — the
 * public surface (scanForSecrets, redactSecrets,
 * decodedPayloadViews, SecretMatch, ScanResult) is re-exported here unchanged.
 */

import { CREDENTIAL_PATTERNS, catalogMatches, isVendorsKey, patternEvidence } from "./credential-patterns.js";
import { detectHighEntropyTokens } from "./entropy-detector.js";
import { INSIDE_BYTES, INSIDE_WORD } from "./inside-word.js";
import { hasSecretEffect, restsAlsoOn, sendVerdict, type SecretEffect } from "./evidence.js";
import {
  type SecretMatch,
  disguisedEvidence,
  maskSecret,
  peelEncodedRuns,
  scanEncodedViews,
} from "./secret-decode-engine.js";
import {
  buildNormalizedView,
  scanNormalizedView,
  scanKnownValues,
} from "./secret-normalize.js";
import { hasKnownSecretValues } from "./known-secrets.js";

export type { SecretMatch };

interface ScanResult {
  clean: boolean;
  matches: SecretMatch[];
  scannedLength: number;
}

/** Does [start, end) overlap any of `spans`? Sorted by start with a running
 *  maximum end, so each question is one binary search. */
function coverageOf(spans: readonly SecretMatch[]): (start: number, end: number) => boolean {
  const sorted = [...spans].sort((a, b) => a.startIndex - b.startIndex);
  const maxEnd: number[] = [];
  for (const m of sorted) maxEnd.push(Math.max(m.endIndex, maxEnd[maxEnd.length - 1] ?? 0));
  return (start, end) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid].startIndex < end) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && maxEnd[lo - 1] > start;
  };
}

/** The one of `spans` that [start, end) lies inside of, being less than all of it. */
function keyAround(spans: readonly SecretMatch[]): (start: number, end: number) => SecretMatch | undefined {
  if (spans.length === 0) return () => undefined;
  const found = [...spans];
  const overlaps = coverageOf(found);
  return (start, end) => (!overlaps(start, end) ? undefined : found.find((m) => m.startIndex <= start && end <= m.endIndex && end - start < m.endIndex - m.startIndex));
}

/** The keys that stand in `text` with no break at one end or the other, less what
 *  `found` has as a key already. A label's guess over one rests on it too. */
function keysInsideWords(text: string, found: readonly SecretMatch[], inMedia: boolean): SecretMatch[] {
  const isKnown = coverageOf(found.filter((m) => m.evidence !== "label" && m.evidence !== "connection"));
  const keys = (inMedia ? INSIDE_BYTES : INSIDE_WORD).flatMap((pattern) => [...catalogMatches(pattern, text)].map((match): SecretMatch => {
    const value = match[0], startIndex = match.index, endIndex = startIndex + value.length;
    return {
      type: pattern.type,
      evidence: disguisedEvidence(pattern, match),
      pattern: `${pattern.name} (inside a word)`,
      value: value.slice(0, 20) + (value.length > 20 ? "..." : ""),
      masked: maskSecret(value),
      startIndex, endIndex, valueStart: startIndex, valueEnd: endIndex,
    };
  })).filter((m) => !isKnown(m.startIndex, m.endIndex));
  if (keys.length === 0) return keys;
  const holdsKey = coverageOf(keys);
  for (const m of found) if (holdsKey(m.startIndex, m.endIndex)) restsAlsoOn(m, ["disguised-format"]);
  return keys;
}

/** Scan text for secret patterns. `inMedia`: it was read out of a picture's or video's
 *  bytes (inside-word.ts INSIDE_BYTES). */
export function scanForSecrets(text: string, inMedia = false): ScanResult {
  const matches: SecretMatch[] = [];

  let inExactKey: ((start: number, end: number) => SecretMatch | undefined) | undefined;
  for (const pattern of CREDENTIAL_PATTERNS) {
    // The exact formats come first in the catalog: what a looser prefix takes of
    // a key already found whole (`sk-proj-` up to its first `_`) is no other key,
    // and says of that one what it rests on too.
    if (pattern.evidence !== "exact") inExactKey ??= keyAround(matches);
    for (const match of catalogMatches(pattern, text)) {
      const value = match[1] || match[0];
      if (pattern.evidence === "prefix") {
        const whole = inExactKey!(match.index, match.index + match[0].length);
        if (whole) { restsAlsoOn(whole, ["prefix"]); continue; }
      }
      // The captured value is the tail of every capturing catalog shape
      // (label, then value), so its last occurrence in the match is its span.
      const valueStart = match.index + match[0].lastIndexOf(value);
      matches.push({
        type: pattern.type,
        evidence: patternEvidence(pattern, value),
        pattern: pattern.name,
        value: value.slice(0, 20) + (value.length > 20 ? "..." : ""),
        masked: maskSecret(value),
        startIndex: match.index,
        endIndex: match.index + match[0].length,
        ...(match[1] || pattern.evidence === "exact" ? { valueStart, valueEnd: valueStart + value.length } : {}),
        ...(pattern.evidence === "marker" ? { marker: true as const } : {}),
      });
    }
  }

  for (const m of keysInsideWords(text, matches, inMedia)) matches.push(m);

  // Build the normalized view and the decode peel once; the credential, encoded
  // and known-value passes all read them (one fold, one peel per scan).
  const normalizedView = buildNormalizedView(text);
  const peeled = peelEncodedRuns(text);

  // Additive evasion-resistant passes: a secret present only in a normalized or
  // decoded view of the text still makes the result NOT clean, with a span that
  // points at the real offending bytes in `text`. Pushed one by one: a spread of
  // a large match list overflows the call stack.
  for (const m of scanNormalizedView(text, matches, normalizedView)) matches.push(m);
  for (const m of scanEncodedViews(peeled)) matches.push(m);

  // Known-secret-value pass: a registered stored secret value (raw, encoded, or
  // normalized) makes the scan NOT clean even when it matches no pattern, so the
  // egress guard blocks and the taint path taints on the user's ACTUAL secrets.
  for (const m of scanKnownValues(text, normalizedView, peeled)) matches.push(m);

  // Additive entropy pass: catch UNKNOWN secrets (random tokens with no
  // recognizable prefix) the catalog can't match. De-duped against catalog
  // matches — only emit for runs not already covered by a known shape so we
  // don't relabel an Anthropic/GitHub key as a generic high-entropy token.
  // The entropy runs never overlap each other, so the earlier matches are
  // indexed once (a scan over a base64 image yields tens of thousands of runs).
  const covered = coverageOf(matches);
  for (const e of detectHighEntropyTokens(text)) {
    if (covered(e.startIndex, e.endIndex)) continue;
    matches.push({
      type: "high-entropy-token",
      evidence: "random",
      pattern: "High-Entropy Token",
      value: e.value.slice(0, 20) + (e.value.length > 20 ? "..." : ""),
      masked: maskSecret(e.value),
      startIndex: e.startIndex,
      endIndex: e.endIndex,
      valueStart: e.startIndex,
      valueEnd: e.endIndex,
    });
  }

  // One match for a span: the first, unless a later one is refused outright and
  // it is not (the user's own stored AWS key is both a catalog shape and a known
  // value). The one kept says what the others rested on; a refused one needs no
  // guess's word beside it.
  const bySpan = new Map<string, number>();
  const deduped: SecretMatch[] = [];
  for (const m of matches) {
    const key = `${m.startIndex}:${m.endIndex}`;
    const at = bySpan.get(key);
    if (at === undefined) {
      bySpan.set(key, deduped.length);
      deduped.push(m);
    } else if (matchTier(m) === "control" && matchTier(deduped[at]) !== "control") {
      deduped[at] = m;
    } else {
      restsAlsoOn(deduped[at], [m.evidence, ...(m.also ?? [])]);
    }
  }

  return {
    clean: deduped.length === 0,
    matches: deduped,
    scannedLength: text.length,
  };
}

/** The matches in `text` that have this effect (evidence.ts): what a caller that
 *  acts on a secret asks for, instead of scanning and judging the matches itself. */
export function secretsWithEffect(text: string, effect: SecretEffect, inMedia = false): SecretMatch[] {
  return scanForSecrets(text, inMedia).matches.filter((m) => hasSecretEffect(m, effect));
}

/**
 * Only the known-secret-value pass of scanForSecrets: registered values, raw,
 * encoded or normalized. For output whose credential SHAPES are legitimate
 * content (a source file's example key) but where the user's actual secrets
 * must still never appear.
 */
export function scanKnownSecretValues(text: string): SecretMatch[] {
  if (!hasKnownSecretValues()) return [];
  return scanKnownValues(text, buildNormalizedView(text), peelEncodedRuns(text));
}

/**
 * The known-value pass over the given values instead of the registry — raw,
 * encoded or normalized — for secrets that belong to one result only (what a
 * page holds while an evaluate script runs). `pattern` names the matches.
 */
export function scanHeldValues(text: string, held: readonly string[], pattern: string): SecretMatch[] {
  if (held.length === 0) return [];
  return scanKnownValues(text, buildNormalizedView(text), peelEncodedRuns(text), held, pattern);
}

/**
 * What a send meets for this match, as a refusal names it. "control": refused
 * outright (the user's own stored secret, found byte for byte, or encoded
 * content the scan could not inspect: nobody can vouch for either at a glance).
 * "advisory": a guess, which a person who recognizes the destination can
 * resolve. Which evidence is which is evidence.ts's `sendVerdict`.
 */
export function matchTier(m: SecretMatch): "control" | "advisory" {
  return sendVerdict(m) === "refuse" ? "control" : "advisory";
}

/**
 * A guess, put to a person: what the scan took for a key, `where` it sits, and
 * enough of the text to judge it by without putting a whole real key on a
 * card (a card's text is logged). The flagged text keeps its ends, and what it
 * is attached to is shown around it: the name it is assigned to and the rest
 * of its own word, never a neighbouring value. "random-looking text on line 71
 * ("url": "https://ods.od.nih.gov/factsheets/Calcium-…sional/")" reads as a
 * web address; `("Calcium-…sional")` alone read as nothing (2026-11-21).
 */
export function secretMatchPhrase(scanned: string, match: SecretMatch, where: string): string {
  const what = match.evidence === "random"
    ? "random-looking text"
    : `the shape of ${/^[aeiou]/i.test(match.pattern) ? "an" : "a"} ${match.pattern}`;
  const seen = scanned.slice(match.startIndex, match.endIndex);
  const masked = seen.length <= 12 ? seen.slice(0, 2) + "…" : `${seen.slice(0, 8)}…${seen.slice(-6)}`;
  const [before, after] = attachedText(scanned, match);
  return `${what} ${where} ("${before}${masked}${after}")`;
}

const CONTEXT_CHARS = 60;

/** What the flagged text is attached to, on its own line: before it, the name
 *  it is assigned to (`"url": "`, `TOKEN=`) and the start of its own word (a
 *  URL's host and path); after it, the end of that word. Stops at whitespace,
 *  quotes and list punctuation, so the value beside it is never shown. */
function attachedText(scanned: string, match: SecretMatch): [string, string] {
  const lineStart = scanned.lastIndexOf("\n", match.startIndex - 1) + 1;
  const left = scanned.slice(Math.max(lineStart, match.startIndex - CONTEXT_CHARS), match.startIndex);
  const right = scanned.slice(match.endIndex, match.endIndex + CONTEXT_CHARS).split("\n")[0];
  const before = left.match(/(?:[\w.$-]{1,40}["']?\s*[:=]\s*["']?)?[^\s"'`,;{}()[\]]*$/)?.[0] ?? "";
  const after = right.match(/^[^\s"'`,;{}()[\]]*/)?.[0] ?? "";
  // Cut by the length cap, not by a boundary: say so.
  return [before.length === CONTEXT_CHARS ? `…${before}` : before, after.length === CONTEXT_CHARS ? `${after}…` : after];
}

/** Files whose content the secret scan does not judge: a data URI in a
 *  stylesheet or an SVG is image bytes, not a token. */
export function isSecretScannedFile(filePath: string): boolean {
  const ext = filePath.split(".").pop()?.toLowerCase() || "";
  return ext !== "css" && ext !== "svg";
}

/** Redact all detected secrets from text. Matches that overlap are one stretch,
 *  under the name of the first: put in one after the other, a mask of another
 *  length than its secret moved what the next one covered, and left its end. */
export function redactSecrets(text: string): string {
  const found = secretsWithEffect(text, "hide:record").sort((a, b) => a.startIndex - b.startIndex || b.endIndex - a.endIndex);
  // Joined once: rebuilt for each match, a text of ten thousand key lines was
  // copied ten thousand times.
  const out: string[] = [];
  let coveredTo = 0;
  for (const match of found) {
    if (out.length === 0 || match.startIndex >= coveredTo) out.push(text.slice(coveredTo, match.startIndex), `[REDACTED:${match.pattern}]`);
    coveredTo = Math.max(coveredTo, match.endIndex);
  }
  return out.join("") + text.slice(coveredTo);
}

/**
 * Expand `text` into every view a content-overlap check should inspect: the raw
 * text, its NFKC/homoglyph/control-stripped normalized view, and every decoded
 * view of every base64/hex/percent-encoded run inside it, every layer. Reads the
 * scanner's own peel (peelEncodedRuns) and normalized view, so a taint overlap
 * or canary check can't drift from the secret scanner on "what counts as the
 * same bytes under encoding." Bounded by the same input-scaled decode budget.
 * A run that budget could not cover contributes the views it got; the
 * scanner's uninspected match is what fails such a payload closed.
 *
 * The raw text is always views[0]; the rest are derived. Callers should treat
 * the strings as content to fingerprint/search — never echo them (a decoded run
 * may itself be a secret).
 */
export function decodedPayloadViews(text: string): string[] {
  const views: string[] = [text];
  if (!text) return views;

  const norm = buildNormalizedView(text).normalized;
  if (norm !== text) views.push(norm);

  for (const p of peelEncodedRuns(text)) for (const v of p.views) views.push(v);
  // A web form writes a space as `+`, so its words run together in every view above.
  return [...views, ...views.filter((v) => v.includes("+")).map((v) => v.replace(/\+/g, " "))];
}

export type { ScanResult };

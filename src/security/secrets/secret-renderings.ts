/**
 * Where a known value stands in a text, in any rendering this codebase writes.
 *
 * It compares characters and compiles nothing, so a value of any length can be
 * looked for. Each value used to become one regular expression, some 24 times
 * its length: past about 10,000 characters the engine refuses that ("Regular
 * expression too large"), and since every log line is redacted, a command that
 * printed a file in base64 as a credential's value took the server down
 * (2026-12-27). A value too long to look for would be one that gets out, so
 * there is no length past which this gives up.
 */

// ── JSON-escaped renderings ──────────────────────────────────────────────
//
// Redaction matches the secret's BYTES, so a producer that re-encodes its
// output slides a registered secret straight past it. That is not theoretical:
// browser.layout_report's page script serializes every non-ASCII code point
// plus `<`, `>`, `[` and the control chars as a \uXXXX escape, so a secret
// containing any of those characters reached the model unredacted — the
// encoding changed underneath a byte matcher. The fix belongs here, at the
// redaction boundary: each registered value is matched against its plaintext
// form AND against the JSON-escaped renderings THIS codebase produces.
//
// SCOPE — stated honestly. This covers JSON string / \uXXXX escaping ONLY:
//   - plaintext;
//   - `JSON.stringify(v).slice(1,-1)` (backslash, quote, the short escapes for
//     backspace/tab/newline/formfeed/return, and the other control chars,
//     which JSON.stringify writes as a 6-char escape);
//   - that, plus the producer's extra class (`<`, `>`, `[`, and every code
//     unit at or above U+007F) forced to \uXXXX — the layout-report rendering;
//   - every code unit as \uXXXX (a maximally-escaped serializer).
// It does NOT cover arbitrary re-encodings — base64, URL/percent-encoding,
// HTML entities, quoted-printable, per-character splitting or interleaving.
// Those are unfixable by substring matching and are explicitly out of scope
// here; the secret SCANNER (secret-decode-engine.ts / secret-normalize.ts) is
// the layer that peels and normalizes those.
//
// The producer class below is a local copy of layout-report.ts's
// LAYOUT_REPORT_JSON_ESCAPE, deliberately NOT imported: this security leaf must
// not depend on browser code. The two are pinned by the end-to-end test in
// test/browser-layout-report-adversarial.test.ts, which runs the real script
// through the real wrapper and asserts the secret appears in no form.

/** The extra class the layout-report serializer forces to \uXXXX. */
function isProducerEscaped(code: number): boolean {
  return code === 0x3c /* < */ || code === 0x3e /* > */ || code === 0x5b /* [ */ || code >= 0x7f;
}

const hex4 = (code: number): string => "\\u" + code.toString(16).padStart(4, "0");

/** Every rendering of `value` we match, plaintext first, de-duped. */
export function renderingsOf(value: string): string[] {
  // JSON.stringify's own escaping. Its output is ASCII-safe for the escapes it
  // writes, so the producer pass below only rewrites characters it left literal.
  const json = JSON.stringify(value).slice(1, -1);
  let producer = "";
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    producer += isProducerEscaped(code) ? hex4(code) : json[i];
  }
  let all = "";
  for (let i = 0; i < value.length; i++) all += hex4(value.charCodeAt(i));
  return [...new Set([value, json, producer, all])];
}

const HEX_ESCAPE = /\\u[0-9a-fA-F]{4}/;

/** Is `rendering[at]` one of the four digits of a \uXXXX escape? */
function isEscapeDigit(rendering: string, at: number): boolean {
  for (let start = Math.max(0, at - 5); start <= at - 2; start++) {
    if (rendering[start] === "\\" && HEX_ESCAPE.test(rendering.slice(start, start + 6))) return true;
  }
  return false;
}

/** Does `rendering` stand at `at`? Exactly, but for the hex digits of an escape,
 *  which match in either case: the layout-report script and JSON.stringify emit
 *  lowercase, a different serializer may not. The secret itself is never made
 *  case-insensitive. */
function standsAt(text: string, rendering: string, at: number): boolean {
  if (at + rendering.length > text.length) return false;
  for (let i = 0; i < rendering.length; i++) {
    if (text.charCodeAt(at + i) === rendering.charCodeAt(i)) continue;
    if (text[at + i].toLowerCase() !== rendering[i].toLowerCase() || !isEscapeDigit(rendering, i)) return false;
  }
  return true;
}

/** The first place at or after `from` where `rendering` stands, or -1. */
function nextStanding(text: string, rendering: string, from: number): number {
  const escape = rendering.search(HEX_ESCAPE);
  if (escape === -1) return text.indexOf(rendering, from);
  const lead = rendering.slice(0, escape + 2); // up to the first digit that may differ in case
  let at = text.indexOf(lead, from);
  while (at !== -1 && !standsAt(text, rendering, at)) at = text.indexOf(lead, at + 1);
  return at;
}

/** Every place `value` stands in `text`, left to right and never overlapping;
 *  where two renderings start together, the one {@link renderingsOf} lists first. */
function* standings(text: string, value: string): Generator<{ start: number; end: number }> {
  if (text.length < value.length) return; // no rendering is shorter than the value
  // Every rendering but the plain one holds a backslash.
  const renderings = text.includes("\\") ? renderingsOf(value) : [value];
  const next = renderings.map((rendering) => nextStanding(text, rendering, 0));
  for (;;) {
    let first = -1;
    for (let i = 0; i < next.length; i++) if (next[i] !== -1 && (first === -1 || next[i] < next[first])) first = i;
    if (first === -1) return;
    const start = next[first];
    const end = start + renderings[first].length;
    yield { start, end };
    for (let i = 0; i < next.length; i++) if (next[i] !== -1 && next[i] < end) next[i] = nextStanding(text, renderings[i], end);
  }
}

export function standsIn(text: string, value: string): boolean {
  return !standings(text, value).next().done;
}

/** `text` with every standing of `value` replaced. */
export function replaceStanding(text: string, value: string, replacement: string): string {
  let out = "";
  let kept = 0;
  for (const { start, end } of standings(text, value)) {
    out += text.slice(kept, start) + replacement;
    kept = end;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

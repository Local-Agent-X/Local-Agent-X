/**
 * The start and the end of a long text with its secrets masked, without
 * reading the middle: masking a 10 MB file to show 600 characters of it held
 * the event loop for seconds.
 *
 * Each end is masked inside a window much longer than what is shown of it. A
 * window's edge may cut a secret in two, and half a secret is not recognised,
 * so nothing is given that could be the half of one: only text at least
 * MARGIN from the edge, before any unbroken run or key block the edge cuts,
 * and before anything found that reaches past that point.
 */
import { secretsWithEffect } from "../security/secrets/index.js";
import { redactString } from "./redactor.js";

/** How much of each end is read. */
const WINDOW = 64 * 1024;
/** Longer than any credential of a bounded length (the longest, a service
 *  key's token, is 12,000 characters: credential-patterns.ts). Those without
 *  a bound are one unbroken run or a key block. */
const MARGIN = 16 * 1024;
/** What ends an unbroken run: no key, token or encoded text goes on past it. */
const BREAK = /[\s"'&,]/;
const KEY_BEGINS = "-----BEGIN";
const KEY_ENDS = "-----END";

/** The last place at or before `at` that a run does not go on across. */
function breakBefore(text: string, at: number): number {
  let i = at;
  while (i > 0 && !BREAK.test(text[i - 1])) i--;
  return i;
}

/** The first place at or after `at` that a run does not go on across. */
function breakAfter(text: string, at: number): number {
  let i = at;
  while (i < text.length && !BREAK.test(text[i])) i++;
  return i;
}

function maskedStart(window: string): string {
  let to = breakBefore(window, window.length - MARGIN);
  const begins = window.lastIndexOf(KEY_BEGINS);
  if (begins >= 0 && window.indexOf(KEY_ENDS, begins) < 0) to = Math.min(to, begins);
  for (const { startIndex, endIndex } of secretsWithEffect(window, "hide:record").sort((a, b) => b.startIndex - a.startIndex)) {
    if (startIndex < to && endIndex > to) to = startIndex;
  }
  return redactString(window.slice(0, to)).redacted;
}

function maskedEnd(window: string): string {
  let from = breakAfter(window, MARGIN);
  const ends = window.indexOf(KEY_ENDS);
  if (ends >= 0 && window.lastIndexOf(KEY_BEGINS, ends) < 0) {
    const closes = window.indexOf("-----", ends + KEY_ENDS.length);
    from = Math.max(from, closes < 0 ? window.length : closes + 5);
  }
  for (const { startIndex, endIndex } of secretsWithEffect(window, "hide:record").sort((a, b) => a.endIndex - b.endIndex)) {
    if (startIndex < from && endIndex > from) from = endIndex;
  }
  return redactString(window.slice(from)).redacted;
}

/** Both ends of `text`, masked, or null when it is short enough to mask whole.
 *  An end nobody can vouch for (one run of encoded text, say) is "". */
export function redactedEnds(text: string): { start: string; end: string } | null {
  if (text.length <= 2 * WINDOW) return null;
  return { start: maskedStart(text.slice(0, WINDOW)), end: maskedEnd(text.slice(-WINDOW)) };
}

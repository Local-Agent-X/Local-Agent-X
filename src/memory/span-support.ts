/**
 * Whether a stretch of the user's words is about a text a model wrote from it: by the
 * words and numbers they share, in any script. It says what the words are about, never
 * who wrote them or that the text is true (owner-quote.ts, promotion-gate.ts).
 */
import { splitWords } from "./text-utils.js";

function backingWords(text: string): string[] {
  const stop = new Set(["the", "a", "an", "to", "that", "this", "my", "me", "i", "user", "please", "remember", "save", "profile", "project", "is", "am", "are", "be", "of", "in", "and", "prefer", "response", "respons", "without", "current", "currently", "tak", "taking"]);
  return splitWords(text, "@").map((word) => word.replace(/^@/, "").replace(/(?:ing|ed|es|s)$/, ""))
    .map((word) => (["hate", "dislik"].includes(word) ? "aversion" : ["love", "lov", "like"].includes(word) ? "affinity" : word))
    .filter((word) => word.length > 1 && !stop.has(word));
}

/** A letter of a script the stop list has no words of (µ and the like belong to none). */
const UNLISTED_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Common}]/u;

/** The words the stop list cannot judge, one-letter ones included: a Korean or
 *  Chinese word can be one character. */
function unjudgedWords(text: string): string[] {
  return splitWords(text, "@").map((word) => word.replace(/^@/, "")).filter((word) => UNLISTED_LETTER.test(word));
}

/** At least 60% of `proposed`'s words, and every number in it, are in `span`:
 *  the span is about it. It keeps the background pass from saving what its message does
 *  not say, and the rule sweep from taking out what the user asked for; no save gets the
 *  user's label or their protection by it. A word the stop list cannot judge must itself be in
 *  `span`: "मैं … में हूँ और … हूँ" alone is 60% of a sentence about another city. */
export function supportedBy(span: string, proposed: string): boolean {
  const evidence = new Set(backingWords(span));
  const claims = backingWords(proposed);
  if (claims.length === 0) return false;
  if (proposed.match(/\p{Nd}+/gu)?.some((number) => !span.includes(number))) return false;
  const given = new Set(unjudgedWords(span));
  if (unjudgedWords(proposed).some((word) => !given.has(word))) return false;
  return claims.filter((word) => evidence.has(word)).length / claims.length >= 0.6;
}

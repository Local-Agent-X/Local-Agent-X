// A key in the middle of a longer word. The shapes of the catalog ask for a break
// at their ends, since that is where a key stands in ordinary text. A key does not
// stop being one when a letter is stuck to it: the `n` of a written `\n`, the name of
// a field in a file's bytes, the next value of a list with nothing between.
//
// So every entry says, in `insideWord`, how it is known without a break, or why it
// can't be. What decides is chance: how often ordinary text and noise come to the
// same letters. Two things make a shape common there, and each has its rule:
//
// - Its prefix ends an ordinary word: `task-`, `block_`. English has no word that ends
//   in `sk` or `ck` behind a consonant, so behind a vowel it is a word's end.
// - All of it is letters and digits, or its prefix is three characters, so a blob
//   comes to it by chance: a protein's letters come to `AKIA` once in 160,000, and a program in base64, which is full of
//   `A`, to a whole access key with no digit in it. A key
//   with a few letters stuck to it is not in a blob; one in a longer stretch of the
//   same letters may be.
//
// A match found so rests on `disguised-format` or `disguised-guess` (evidence.ts), as one
// in a decoded text does: it is refused, asked about and hidden in output like those,
// and a file being read is not masked for it. How often each shape is met by chance is
// measured in inside-word.test.ts.
import { CREDENTIAL_PATTERNS, type CredentialPattern } from "./credential-patterns.js";
import type { MatchInContext } from "./names-not-values.js";

/** An entry that is known in the middle of a word. */
interface KnownInside {
  /** What it is there, with no break asked for: the entry's own shape, or where that
   *  takes any length, the one its vendor's keys have. */
  shape: "its own" | RegExp;
  /** What else the value has to be. */
  is?: (value: string) => boolean;
  /** Words end in its prefix: behind a vowel it is one, `unless` the value tells. */
  endsWords?: { unless: (value: string) => boolean };
  /** A blob comes to it: not with more than `most` of these letters stuck to it.
   *  Null when the value tells that it is none of a blob's. */
  blobOf?: (value: string) => { letters: RegExp; most: number } | null;
}
/** What an entry of the catalog says of itself: how it is known in the middle of a
 *  word, why it is not, or that it asks for no break to begin with. */
export type InsideWord = KnownInside | { needsBreak: string } | { asksForNone: true };

/** Is a match without a break the key it looks like? */
function holds(rule: KnownInside, { value, before, after }: MatchInContext): boolean {
  if (rule.is && !rule.is(value)) return false;
  if (rule.endsWords && /[aeiouy]$/i.test(before) && !rule.endsWords.unless(value)) return false;
  const blob = rule.blobOf?.(value);
  if (!blob) return true;
  let stuck = 0;
  for (let at = before.length - 1; at >= 0 && blob.letters.test(before[at]); at--) stuck++;
  for (let at = 0; at < after.length && blob.letters.test(after[at]); at++) stuck++;
  return stuck <= blob.most;
}

const withoutBreaks = (regex: RegExp): RegExp => new RegExp(regex.source.replace(/^(?:\\b|\(\?<!\[[^\]]*\]\))|\(\?!\[[^\]]*\]\)$/g, ""), "g");

/** The entries that are found inside a word, each as an entry that is. */
export const INSIDE_WORD: readonly CredentialPattern[] = CREDENTIAL_PATTERNS.flatMap((entry): CredentialPattern[] => {
  const rule = entry.insideWord;
  if (!("shape" in rule)) return [];
  const { accept, confirmed, find, type, name, evidence } = entry, regex = rule.shape === "its own" ? withoutBreaks(entry.regex) : rule.shape;
  const isOne = (match: MatchInContext): boolean => (!accept || accept(match.value)) && holds(rule, match);
  return [{ type, name, evidence, confirmed, insideWord: rule, regex, loose: true, namesNotValue: (match) => !isOne(match), ...(find ? { find } : { overlaps: true }) }];
});

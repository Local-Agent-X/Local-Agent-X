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
// measured in inside-word.test.ts. Both rules are for text: in a picture's or a video's
// own bytes, where a row of one colour is a row of one letter, neither holds.
import { CREDENTIAL_PATTERNS, type CredentialPattern } from "./credential-patterns.js";
import { isWrittenName } from "./entropy-detector.js";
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
export type InsideWord = KnownInside | { needsBreak: string; /** What it is in bytes that are no text. */ inBytes?: RegExp } | { asksForNone: true };

/** Of the lengths a shape allows, how many are tried from its shortest on. */
const MOST_LENGTHS = 100;

/** Does this length end in the middle of a word, of what is a name with all of that
 *  word? What is left of `…ConfigurationHandler` without its last letters reads as none.
 *  Of what stands behind, no more counts than a word has letters. */
const cutsAName = (value: string, size: number): boolean => {
  const rest = /^[a-z]{1,12}/.exec(value.slice(size))?.[0];
  return rest !== undefined && /[A-Za-z]/.test(value[size - 1]) && isWrittenName(value.slice(0, size) + rest);
};

/** Is there a key at the start of the match, of any length its shape allows? Letters
 *  behind a key that its body could have are taken for more of it, and what is one key
 *  and eighty `2`s is judged to be none. */
function startsWithOne(match: MatchInContext, whole: RegExp | null, isOne: (match: MatchInContext) => boolean): boolean {
  if (isOne(match)) return true;
  if (!whole) return false;
  const { value, before, after, name } = match;
  for (let size = 1, tried = 0; size < value.length && tried < MOST_LENGTHS; size++) {
    const shorter = value.slice(0, size);
    if (!whole.test(shorter)) continue;
    tried++;
    if (cutsAName(value, size)) continue;
    if (isOne({ whole: shorter, value: shorter, name, before, after: value.slice(size) + after })) return true;
  }
  return false;
}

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

const withoutWords = (rule: InsideWord): InsideWord =>
  "shape" in rule ? { shape: rule.shape, is: rule.is } : "inBytes" in rule && rule.inBytes ? { shape: rule.inBytes } : rule;

const foundInside = (inBytes: boolean): CredentialPattern[] => CREDENTIAL_PATTERNS.flatMap((entry): CredentialPattern[] => {
  const rule = inBytes ? withoutWords(entry.insideWord) : entry.insideWord;
  if (!("shape" in rule)) return [];
  const { accept, confirmed, find, type, name, evidence } = entry, regex = rule.shape === "its own" ? withoutBreaks(entry.regex) : rule.shape;
  const isOne = (match: MatchInContext): boolean => (!accept || accept(match.value)) && holds(rule, match);
  const whole = !find && /\{\d+,\d+\}/.test(regex.source) ? new RegExp(`^(?:${regex.source})$`) : null;
  return [{ type, name, evidence, confirmed, insideWord: rule, regex, loose: true, namesNotValue: (match) => !startsWithOne(match, whole, isOne), ...(find ? { find } : { overlaps: true }) }];
});

export const INSIDE_WORD: readonly CredentialPattern[] = foundInside(false);
/** The same in the bytes of a picture or video, and in what those unpack to. Neither
 *  prose nor a document in base64, they have no words that end in a key's prefix and
 *  no blob but their own noise, which comes to no shape: so there every shape with a
 *  prefix of its own is found, whatever stands beside it. */
export const INSIDE_BYTES: readonly CredentialPattern[] = foundInside(true);

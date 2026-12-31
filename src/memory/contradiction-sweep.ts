/**
 * Contradiction detection for profile-file bullets and Facts DB entries.
 *
 * Pure functions, no DB or IO. Shared by:
 *   - personality.ts dedupeProfileMarkdown (strips contradicting bullets
 *     within USER.md / HEART.md / IDENTITY.md before persisting)
 *   - index-facts-mutate.ts rememberFact (auto-invalidates contradicting
 *     facts before inserting the new one)
 *
 * Two rules, checked per pair:
 *
 * Polarity rule:
 *   1. Tokenize each candidate strict (alphanumeric, length ≥ 3, stopwords
 *      removed — see text-utils.ts).
 *   2. Compute asymmetric overlap = shared / min(|A|, |B|). Asymmetric
 *      because the affirmative version of a rule is often verbose
 *      ("Always greet in Spanish at the start of every conversation...")
 *      while the negation is terse ("No Spanish greetings"); Jaccard
 *      under-counts the overlap in that shape.
 *   3. If overlap ≥ OVERLAP_THRESHOLD (0.4) AND polarity differs (one has
 *      a negation/retraction marker, the other doesn't) → contradiction.
 *   4. Resolution: prefer the negation. Corrections to durable rules are
 *      overwhelmingly phrased as "stop X" / "don't X" / "no longer X",
 *      so the negation is almost always the more recent state. It also keeps
 *      a line a model inferred from overturning a prohibition.
 *   5. The exception: the user's own newer words. An item's `overrules` says,
 *      from the record of who said what, that the user has since said the
 *      opposite of a prohibition; then the prohibition is the one dropped.
 *      Without that record the negation is kept.
 *
 * Exclusive-slot rule (same polarity):
 *   "X works at Google" then "X works at Microsoft" — no negation anywhere,
 *   but the slot holds one value. Both statements are parsed into relation
 *   triples (relation-patterns.ts, the canonical S-P-O extractor); when two
 *   items yield the same subject + same EXCLUSIVE predicate with different
 *   objects, the newer one supersedes. Predicates are a deliberately narrow
 *   present-tense set — "likes coffee" then "likes tea" is accumulation,
 *   not contradiction, and past tense ("worked at Google") is history that
 *   coexists with the present. Resolution: ITEMS MUST BE ORDERED OLDEST →
 *   NEWEST; the higher index wins.
 *
 * The 0.4 threshold + strict-tokenization combination was chosen to fire
 * on the Spanish-greeting test case ("Use English by default, no Spanish
 * greetings" vs "Always greet in Spanish") while rejecting weak overlap
 * like "Use light mode by default" vs "Never enable dark mode" (one
 * shared content token after stopword strip).
 */

import { splitWords, tokenizeStrict } from "./text-utils.js";
import { extractRelationTriples } from "./relation-patterns.js";
import { slugify } from "./utils.js";

export const OVERLAP_THRESHOLD = 0.4;

// Phrases that flip the polarity of a rule. Detected on the RAW text
// (before tokenization) because the strict tokenizer strips "no" and
// "not" as stopwords. Pattern set is intentionally narrow — broader
// natural-language negation detection would false-positive on neutral
// uses like "no preference set".
const NEGATION_PATTERNS: RegExp[] = [
  /\bno\s+(\w+)/i,           // "no Spanish", "no dark mode"
  /\bnot\b/i,                // "do not", "is not"
  /\bnever\b/i,              // "never use X"
  /\bdon['\u2019]?t\b/i,     // "don't", "dont"
  /\bdoesn['\u2019]?t\b/i,
  /\bstop\b/i,
  /\bcease\b/i,
  /\bavoid\b/i,
  /\brefrain\b/i,
  /\bno\s+longer\b/i,        // "no longer wants"
];

export function hasNegation(text: string): boolean {
  return NEGATION_PATTERNS.some(p => p.test(text));
}

/** Words that may deny what a sentence of the user's names, beside hasNegation's.
 *  Read only to leave a prohibition standing, so one too many costs a repeat. */
const MAY_DENY = /n['\u2019]t\b|\b(?:cannot|cant|wont|shouldnt|wouldnt|didnt|isnt|nor|neither|none|nobody|nothing|without|hates?|dislikes?|quit|refuse|instead of|rather than|unless|except)\b/i;

/** Whether nothing in `said`, the user's own sentence, may deny what it names. */
export function deniesNothing(said: string): boolean {
  return !hasNegation(said) && !MAY_DENY.test(said);
}

const POLARITY_WORDS = /\b(?:do not|don['\u2019]?t|does not|doesn['\u2019]?t|no longer|never|not|no|always)\b/gi;

/** `text` without the words that only say do or don't. */
export const withoutPolarity = (text: string): string => text.replace(POLARITY_WORDS, " ");

/** Whether `rule` is `prohibition` without its "never": the same words in the same
 *  order. What stands in for a second opinion where nobody can give one. */
export function isExactOpposite(rule: string, prohibition: string): boolean {
  const words = (text: string) => splitWords(withoutPolarity(text)).join(" ");
  return hasNegation(prohibition) && !hasNegation(rule) && words(rule) !== "" && words(rule) === words(prohibition);
}

export function asymmetricOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / Math.min(a.size, b.size);
}

export interface ContradictionPair<T> {
  keep: T;
  drop: T;
  overlap: number;
  /** `drop` is a prohibition the user has since said the opposite of. */
  overruled?: true;
}

export interface SweepItem<T> {
  text: string;
  payload: T;
  subjectHint?: string;
  /** Whether the user is on record as saying this after, and against, `prohibition`. */
  overrules?: (prohibition: string) => boolean;
}

// Predicates whose object is a single-occupancy slot: a person has one
// current employer, one current home, one current manager. Present tense
// only — extractRelationTriples emits the literal verb, so "worked"/"lived"
// (history, compatible with a new value) never match. Expanding this set
// trades recall for false supersedes that silently delete true facts;
// every addition needs the same exclusivity argument.
export const EXCLUSIVE_PREDICATES = new Set(["works", "lives", "reports"]);

// `${subjectSlug}|${predicate}` → object slug for each exclusive triple in
// the text. subjectHint names the implicit subject (a fact's primary
// entity); profile bullets ("Lives in Portland") fall back to "self".
function exclusiveSlots(text: string, subjectHint?: string): Map<string, string> {
  const slots = new Map<string, string>();
  for (const t of extractRelationTriples(text, [subjectHint || "self"])) {
    if (!EXCLUSIVE_PREDICATES.has(t.predicate)) continue;
    slots.set(`${slugify(t.subject)}|${t.predicate}`, slugify(t.object));
  }
  return slots;
}

function slotsConflict(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const [key, objA] of a) {
    const objB = b.get(key);
    if (objB !== undefined && objB !== objA) return true;
  }
  return false;
}

/**
 * Scan a list of items for contradicting pairs. Each item is paired with
 * an opaque payload — the function only inspects `text` (and the optional
 * `subjectHint`) but returns the original payload for the caller to act on
 * (drop a markdown line, invalidate a fact id, etc).
 *
 * ITEMS MUST BE ORDERED OLDEST → NEWEST: polarity pairs keep the negation
 * side regardless of order unless the other item overrules it, but exclusive-slot pairs keep the higher index
 * (the newer statement). Each item appears in at most one returned pair
 * (greedy: first contradiction wins, then the dropped side is removed from
 * further consideration so it can't cascade).
 */
export function findContradictions<T>(
  items: ReadonlyArray<SweepItem<T>>,
): ContradictionPair<T>[] {
  const tokenized = items.map(it => ({
    text: it.text,
    payload: it.payload,
    overrules: it.overrules,
    tokens: tokenizeStrict(it.text),
    negation: hasNegation(it.text),
    slots: exclusiveSlots(it.text, it.subjectHint),
  }));

  // One that would still lose to another prohibition overrules none, or both
  // it and the one it overruled would go.
  const overrulesAll = (item: (typeof tokenized)[number]) => !!item.overrules && tokenized.every(other =>
    !other.negation || asymmetricOverlap(item.tokens, other.tokens) < OVERLAP_THRESHOLD || item.overrules!(other.text));

  const dropped = new Set<number>();
  const pairs: ContradictionPair<T>[] = [];

  for (let i = 0; i < tokenized.length; i++) {
    if (dropped.has(i)) continue;
    for (let j = i + 1; j < tokenized.length; j++) {
      if (dropped.has(j)) continue;
      const a = tokenized[i];
      const b = tokenized[j];

      if (a.negation === b.negation) {
        // Same polarity — only an exclusive-slot value change contradicts.
        // The newer statement (j; items are oldest → newest) wins.
        if (!slotsConflict(a.slots, b.slots)) continue;
        pairs.push({
          keep: b.payload,
          drop: a.payload,
          overlap: asymmetricOverlap(a.tokens, b.tokens),
        });
        dropped.add(i);
        break; // outer item dropped; advance i
      }

      const overlap = asymmetricOverlap(a.tokens, b.tokens);
      if (overlap < OVERLAP_THRESHOLD) continue;
      // Polarity differs and content overlaps — contradiction. Prefer
      // the negation side, unless the user has since said the opposite.
      const overruled = overrulesAll(a.negation ? b : a);
      const keepIdx = a.negation !== overruled ? i : j;
      const dropIdx = keepIdx === i ? j : i;
      pairs.push({
        keep: tokenized[keepIdx].payload,
        drop: tokenized[dropIdx].payload,
        overlap,
        ...(overruled ? { overruled } : {}),
      });
      dropped.add(dropIdx);
      if (dropIdx === i) break; // outer item dropped; advance i
    }
  }

  return pairs;
}

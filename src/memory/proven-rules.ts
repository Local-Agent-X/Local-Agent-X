/**
 * What becomes of a rule the user is proven to have said (profile-sources.ts
 * ownersRuleOver) beside each prohibition of a profile, notes or a brief that may
 * contradict it. Any other pair of lines is contradiction-sweep.ts's.
 *
 * Its exact opposite is retired, unless the classifier says the two do not contradict:
 * then both stay. Any other prohibition was never proven overruled, so it always stays;
 * the rule goes only when the classifier says the two do contradict. Where nobody could
 * judge them both stay and the user is asked, since word overlap ("greet … in Spanish",
 * "do not greet … in English") is no reason to lose what the user just said.
 */
import { findContradictions, hasNegation, type ContradictionPair } from "./contradiction-sweep.js";
import type { SettledRule } from "./settled-rules.js";

/** What the record says of `rule` against a `prohibition`. "said": the user says it now,
 *  its exact opposite. "proven": they say it now, and it is not. "noted": they said it
 *  before and both were kept, so both stay. Undefined: nothing, so the prohibition stands. */
export type RuleOverrules = (rule: string, prohibition: string) => "said" | "proven" | "noted" | undefined;

export interface Line { text: string; payload: number }
/** `keep` is the prohibition, `drop` the rule. */
interface RulePair extends ContradictionPair<number> { rule: string; prohibition: string; says: ReturnType<RuleOverrules> }

/** The pairs of a rule the record speaks for and each prohibition it may contradict. */
export function provenPairs(lines: readonly Line[], overrules?: RuleOverrules): RulePair[] {
  if (!overrules) return [];
  const prohibitions = lines.filter(({ text }) => hasNegation(text));
  return lines.filter(({ text }) => !hasNegation(text)).flatMap((rule) => {
    const against = prohibitions.flatMap((prohibition) => findContradictions([prohibition, rule])
      .map((pair) => ({ ...pair, rule: rule.text, prohibition: prohibition.text, says: overrules(rule.text, prohibition.text) })));
    return against.some(({ says }) => says) ? against : [];
  });
}

/** Which lines go, by the classifier's verdict on each pair (null: nobody could judge it),
 *  and how that is told. */
export function settleProven(pairs: readonly RulePair[], verdictOf: (pair: RulePair) => boolean | null): { drops: ContradictionPair<number>[]; settled: SettledRule[] } {
  const drops: ContradictionPair<number>[] = [];
  const settled: SettledRule[] = [];
  for (const rule of new Set(pairs.map(({ drop }) => drop))) {
    const own = pairs.filter(({ drop }) => drop === rule);
    const loses = own.find((pair) => (pair.says === "proven" && verdictOf(pair) === true) || (pair.says === undefined && verdictOf(pair) !== false));
    if (loses) {
      drops.push(loses);
      settled.push({ line: loses.rule, other: loses.prohibition, outcome: "dropped", ...(loses.says ? { why: "judged" as const } : {}) });
      continue;
    }
    for (const pair of own) {
      const verdict = verdictOf(pair);
      if (pair.says === "said" && verdict !== false) {
        drops.push({ keep: pair.drop, drop: pair.keep, overlap: pair.overlap });
        settled.push({ line: pair.prohibition, other: pair.rule, outcome: "retired" });
      } else if (pair.says === "said" || pair.says === "noted" || (pair.says === "proven" && verdict === null)) {
        settled.push({ line: pair.rule, other: pair.prohibition, outcome: "both", ...(pair.says === "proven" ? { why: "unjudged" as const } : {}) });
      }
    }
  }
  return { drops, settled };
}

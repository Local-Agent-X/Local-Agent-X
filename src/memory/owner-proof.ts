/**
 * Whether a save proves that a statement is the user's own newest word, which is what lets
 * it end or replace what they said before: facts, profile files, agent notes and briefs all
 * ask here. Two proofs, both of the newest message, which the save has to quote and which
 * has to be wholly the user's: it is the statement word for word (owner-statement.ts), or a
 * model judged that it says it (owner-judged.ts).
 *
 * Either proves it as of when that message arrived, however late the save runs: what the
 * user said after it, in any chat, is not ended or outranked by it. A message with no
 * time on record is not known to be the later, and proves nothing against what has one.
 * The fact update_fact names is not among this: it is replaced without a proof.
 */
import { isExactOpposite } from "./fact-opposites.js";
import { judgedToSay, saidBy, type Hangs } from "./owner-judged.js";
import { saysOnly } from "./owner-statement.js";
import { quotedMessageOf, unprovenOf, type MemoryPromotionContext } from "./promotion-gate.js";

/** Whether the user themselves, in the message this save answers, says `statement`
 *  and nothing else. The save must quote that message, but a quote found somewhere in it
 *  is no such proof: the message has to be the statement (owner-statement.ts lists all
 *  that is forgiven). `wholeRule`: what it would end is the statement's exact opposite,
 *  so its words are a whole rule. */
export function ownerSaysWordForWord(context: MemoryPromotionContext | undefined, statement: string, wholeRule = false): boolean {
  const newest = quotedMessageOf(context);
  return !!newest && saysOnly(newest.message, statement, newest.name, wholeRule);
}

/** When the user said `statement` word for word in the message this save answers, if they did. */
export function ownerSaidAt(context: MemoryPromotionContext | undefined, statement: string): number | undefined {
  return ownerSaysWordForWord(context, statement) ? quotedMessageOf(context)?.at : undefined;
}

/** How a save proves that a statement is the user's own newest word: `true`, word for
 *  word; "judged", their message says it in other words and a model read it so. */
export type OwnerProof = boolean | "judged";

/** Whether it does, which is what lets it end a fact the user gave before: the one place
 *  that says so. Ask it last, once all else says the outcome hangs on it: what it cannot
 *  prove word for word is what a model is asked about (owner-judged.ts), and what neither
 *  proves is noted, for the agent to be told to ask (ownerJudgedNote). `hangs`: when the newest
 *  thing it would end or outrank was said, and what the model's reading has to be good enough for. */
export function ownerNowSays(context: MemoryPromotionContext | undefined, statement: string, wholeRule = false, hangs: Omit<Hangs, "wholeRule"> = {}): OwnerProof {
  const newest = quotedMessageOf(context);
  if (newest && saidBy(newest, hangs.latest) && ownerSaysWordForWord(context, statement, wholeRule)) return true;
  if (newest && judgedToSay(newest, statement, { wholeRule, ...hangs })) return "judged";
  unprovenOf(context).add(statement);
  return false;
}

/** The proof of a statement that ends or replaces a fact: when the message that says it
 *  arrived, and whether a model read it so. invalidateFact takes no other. */
export interface ProvenNow { at: number; judged: boolean }

/** ownerNowSays, as the facts code hands it on. */
export function provenNow(context: MemoryPromotionContext | undefined, statement: string, wholeRule = false, hangs: Omit<Hangs, "wholeRule"> = {}): ProvenNow | undefined {
  const proof = ownerNowSays(context, statement, wholeRule, hangs);
  const at = quotedMessageOf(context)?.at;
  return proof && at !== undefined ? { at, judged: proof === "judged" } : undefined;
}

/** Whether the user themselves says `rule` against an older `prohibition`: just it, and
 *  it is the exact opposite. `prohibitedAt`: when that was last said, if known. What the model declares or infers is never read for it. */
export function saidAgainst(context: MemoryPromotionContext | undefined, rule: string, prohibition: string, prohibitedAt?: number): OwnerProof {
  return isExactOpposite(rule, prohibition) && ownerNowSays(context, rule, true, { latest: prohibitedAt });
}

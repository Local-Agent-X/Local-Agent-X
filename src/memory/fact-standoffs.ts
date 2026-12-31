/**
 * Which of the user's own statements may give way to a newer one of theirs only on proof
 * that they said it, or by their own act. Any other fact that changed (a new slip, a new
 * job) the resolver and the sweeps bring up to date by themselves: memory manages itself
 * (owner, 2026-11-04). The rule itself is applied in index-facts-invalidate.ts, and to an
 * end from another machine in sync/facts-sync.ts.
 *
 * - The older one forbids or denies something, or is a rule for how to treat the user, by
 *   the tests the profile files use (contradiction-sweep.ts hasNegation, conduct-rule.ts).
 *   "Does not own a car" counts too: a wrong yes keeps both, a wrong no loses a rule. Not
 *   seen: a prohibition in another language, but for the exact opposite of what is said.
 * - The two say the opposite of each other (fact-opposites.ts).
 * - A save already could not prove which of the two stands, kept both and had the user
 *   asked. Those pairs are on the newer fact (facts.refused_against, ids).
 */
import type Database from "better-sqlite3";
import { conductRuleIn } from "./conduct-rule.js";
import { hasNegation } from "./contradiction-sweep.js";
import { areOpposites, isExactOpposite } from "./fact-opposites.js";

type Db = InstanceType<typeof Database>;
interface Statement { id?: number; content: string; entities: string[] }

/** One is the other's prohibition, word for word. */
export const areRuleAndBan = (a: string, b: string): boolean => isExactOpposite(a, b) || isExactOpposite(b, a);

const idsIn = (json: string | null | undefined): number[] => (json ? JSON.parse(json) as number[] : []);

/** The facts a save of `id` was refused against. */
export const refusedAgainst = (db: Db, id: number | undefined): number[] =>
  idsIn(db.prepare("SELECT refused_against FROM facts WHERE id = ?").pluck().get(id ?? null) as string | null | undefined);

/** A save of `id` did not prove that it stands rather than `others`, and the user is asked. */
export function noteRefused(db: Db, id: number, others: readonly number[]): void {
  const known = refusedAgainst(db, id);
  const all = [...new Set([...known, ...others])].filter((other) => other !== id);
  if (all.length > known.length) db.prepare("UPDATE facts SET refused_against = ? WHERE id = ?").run(JSON.stringify(all), id);
}

/** `id` now stands for `copies`, which say the same: what was undecided of them is of it. */
export function inheritRefused(db: Db, id: number, copies: readonly number[]): void {
  noteRefused(db, id, copies.flatMap((copy) => refusedAgainst(db, copy)));
  const noted = db.prepare("SELECT id, refused_against AS against FROM facts WHERE refused_against IS NOT NULL").all() as Array<{ id: number; against: string }>;
  for (const other of noted) if (idsIn(other.against).some((one) => copies.includes(one))) noteRefused(db, other.id, [id]);
}

/** Whether `old`, a statement of the user's, gives way to `newer` only on their proof or act. */
export function needsOwnersProof(db: Db, old: Statement & { id: number }, newer: Statement | undefined): boolean {
  if (hasNegation(old.content) || conductRuleIn(old.content) !== undefined) return true;
  if (!newer) return false;
  return areRuleAndBan(old.content, newer.content) || areOpposites(old, newer)
    || refusedAgainst(db, newer.id).includes(old.id) || (newer.id !== undefined && refusedAgainst(db, old.id).includes(newer.id));
}

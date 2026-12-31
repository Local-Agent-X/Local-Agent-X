/**
 * Which of the user's own statements may give way to a newer one of theirs only on proof
 * that they said it, or by their own act. Any other fact that changed (a new slip, a new
 * job) the resolver and the sweeps bring up to date by themselves: memory manages itself
 * (owner, 2026-11-04). The rule itself is applied in index-facts-invalidate.ts, and to an
 * end from another machine in sync/facts-sync.ts.
 *
 * - The older one is a rule for the assistant (conduct-rule.ts instructsAssistant). It gives
 *   way only to what says its opposite, or what a save would end it for (settles).
 * - A tool save could not prove which of two stands, kept both and had the user asked. The
 *   pair is on the newer fact (facts.refused_against, ids), and on what takes the place of
 *   either (inheritRefused). It waits for one of the two to be said, and while they are
 *   opposites nothing else said in passing ends either: that may be one of them in other words.
 *
 * What the user denies of themselves ("does not own a car") is a fact like any other. Extraction
 * has nobody to ask and records no pair, so there the resolver settles two opposites.
 *
 * Not seen as a rule, so the resolver may end it on an unproven statement unless a pair is on
 * record: one that does not open as an order ("I'd rather you didn't ...", "Spanish greetings
 * are off limits", "No Spanish greetings", "I refuse ...", "I hate being greeted ...", "You
 * mustn't ...", "Stop ...", "Greet me in Spanish"); one before a name ("Never Google me"); any
 * in another language. Of the contracted forms only "don't" ("dont", with either apostrophe)
 * opens an order; can't, cannot, won't, isn't, shouldn't, mustn't and didn't do not. A rule that
 * changed without a denial ("reply in English", then "in German") stays beside the new one until
 * the user corrects or forgets it.
 */
import type Database from "better-sqlite3";
import { instructsAssistant } from "./conduct-rule.js";
import { findContradictions } from "./contradiction-sweep.js";
import { areOpposites, isExactOpposite } from "./fact-opposites.js";
import { sameTextKey } from "./index-facts-invalidate.js";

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

/** The current facts `id` is undecided against, noted on either. */
function undecidedWith(db: Db, id: number): Array<{ id: number; content: string; entities: string[] }> {
  const rows = db.prepare(`SELECT id, content, entities FROM facts WHERE valid_to IS NULL AND id <> @id AND (
      id IN (SELECT value FROM json_each((SELECT refused_against FROM facts WHERE id = @id)))
      OR (refused_against IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(refused_against) WHERE value = @id)))`).all({ id }) as Array<{ id: number; content: string; entities: string | null }>;
  return rows.map((row) => ({ ...row, entities: JSON.parse(row.entities || "[]") as string[] }));
}

const sayOpposite = (a: Statement, b: Statement): boolean => areRuleAndBan(a.content, b.content) || areOpposites(a, b);
const undecided = (db: Db, a: Statement, b: Statement): boolean => a.id !== undefined && b.id !== undefined
  && (refusedAgainst(db, a.id).includes(b.id) || refusedAgainst(db, b.id).includes(a.id));

/** Whether `old`, a statement of the user's, gives way to `newer` only on their proof or act. */
export function needsOwnersProof(db: Db, old: Statement & { id: number }, newer: Statement | undefined): boolean {
  return instructsAssistant(old.content) || (!!newer && undecided(db, old, newer))
    || undecidedWith(db, old.id).some((other) => sayOpposite(old, other));
}

/** Whether `newer`, proven to be the user's, settles `old`, which waits for that: it says the
 *  same or the opposite, is what a save ends such a statement for (index-facts-mutate.ts
 *  autoInvalidateContradicting; that never ends a prohibition), or is the other of the two
 *  they were asked about. Anything else they said is about something else, whoever judges it. */
export function settles(db: Db, old: Statement & { id: number }, newer: Statement): boolean {
  return sameTextKey(old.content, true) === sameTextKey(newer.content, true) || sayOpposite(old, newer)
    || findContradictions([{ text: old.content, payload: 0 }, { text: newer.content, payload: 1 }]).some(({ drop }) => drop === 0)
    || (!instructsAssistant(old.content) && undecided(db, old, newer));
}

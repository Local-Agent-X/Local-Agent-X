/**
 * What a new statement does to the facts already stored: which copy of it is
 * said again after something else was, and which current facts it corrects.
 * One answer for every way a fact is saved: remember and update_fact
 * (index-facts-mutate.ts), background extraction (index-facts.ts retainSmart)
 * and the sweeps over stored facts (supersede-sweep.ts).
 *
 * The newest statement is the current one, and which is newest is read from the
 * facts' own times. So a statement said again after another that may correct it
 * becomes the newest: kept at its first time, "prefers tea" said after "prefers
 * coffee" looked older than the coffee, and the sweep ended it.
 *
 * A fact is ended here on two grounds only, neither a likeness:
 * - it says the opposite of the statement (fact-opposites.ts), which for a rule and its
 *   prohibition ("Greet Peter", "Never greet Peter") takes the same proof as below;
 * - it is on record as having shown this very statement to be false, and the
 *   statement has now been made again.
 * And a fact the user gave, of whatever kind and wording, only when the save proves
 * besides that the user says exactly the new statement (`ownerSays`, which is
 * promotion-gate.ts ownerSaysExactly). A quote found somewhere in their message is
 * no such proof: "buy some nuts for Ana" does not end "is allergic to nuts". Nor does
 * a repeat without it change anything: "buy some tea for Ana" does not make "prefers tea"
 * newer than the coffee they told since. With it the repeat is a new fact in place of
 * its copy, so the change log shows it and it can be undone.
 *
 * Whatever this does not show stays current beside the statement, for the resolver:
 * two facts of one message, a fact update_fact put in the statement's place (it may
 * have added to it), one whose end the user undid after the statement was saved, and
 * every correction in other words.
 */
import type Database from "better-sqlite3";
import type { FactKind, RetainedFact } from "./types.js";
import type { Statement } from "./fact-repeats.js";
import { rowToFact } from "./utils.js";
import { findResolverCandidates } from "./resolver-candidates.js";
import { invalidateFact, repeatsFact, sameTextKey, type InvalidationActor, type ReplacingStatement } from "./index-facts-invalidate.js";
import { isUserReported, standsAsHigh } from "./fact-provenance-label.js";
import { areOpposites, deniedBy, isExactOpposite } from "./fact-opposites.js";
import { endUndone, undoneEndAt } from "./fact-events.js";

type Db = InstanceType<typeof Database>;
type Origin = { sourceFile: string; provenance?: string | null };

/** Facts compared with a statement: as many as the contradiction pass reads. */
const POOL = 50;

/** Reasons on record that say the replacing fact showed the ended one to be false. Any
 *  other "superseded", update_fact's too, may be a refinement, both still true. */
const CORRECTED = /^superseded by #?\d+: (?:said to be false: |the opposite was said$|what it had corrected was said again$)/;
/** The replacing fact has the ended one's text. */
const SAID_AGAIN = /^(?:superseded by #\d+: said again$|repeats #\d+ )/;

/** When a fact was said, as far as is known. */
const saidAt = (fact: RetainedFact): number => fact.occurredAt ?? fact.timestamp;

function factsById(db: Db, ids: number[]): RetainedFact[] {
  const byId = db.prepare("SELECT * FROM facts WHERE id = ?");
  return ids.flatMap((id) => { const row = byId.get(id) as Record<string, unknown> | undefined; return row ? [rowToFact(row)] : []; });
}

/** The user gave this fact, or may have: its origin is not on record. */
export const mayBeTheirs = (fact: RetainedFact): boolean => fact.provenance == null || isUserReported(fact);

/** Whether a statement of origin `newer` may stand where `older` stood: the user's word,
 *  and one of no recorded origin, gives way only to the user's. */
export function mayTakePlaceOf(newer: Origin, older: Origin): boolean {
  return standsAsHigh(newer, older) && (older.provenance != null || isUserReported(newer));
}

/** Whether a fact that may be about the same thing (a resolver candidate, so one it could
 *  be judged against) was said after `copy` and no later than `until`. Facts of `copy`'s own
 *  message, or of the one being saved, do not count: a message says all of its facts at once.
 *  A fact whose end the user undid after `copy` was saved was said again by that undo. */
export function otherSaidSince(db: Db, hasFts: boolean, copy: RetainedFact, until: number, sourceMessageId?: string): boolean {
  const near = findResolverCandidates(db, hasFts, copy.content, copy.entities, POOL, { excludeId: copy.id });
  return factsById(db, near.map((c) => c.id)).some((other) =>
    !repeatsFact(other.content, copy)
    && (saidAt(other) > saidAt(copy) ? saidAt(other) <= until : (saidAt(other) === saidAt(copy) && other.id! > copy.id!)
      || (endUndone(db, other.id!, copy.id) && undoneEndAt(db, other.id!)! <= until))
    && !(other.sourceMessageId && [copy.sourceMessageId, sourceMessageId].includes(other.sourceMessageId)));
}

/** Whether `copy`, a current fact with the statement's words, is to be replaced by it. */
export function saidAgain(db: Db, hasFts: boolean, copy: RetainedFact, statement: Origin & { at: number; sourceMessageId?: string }): boolean {
  if (statement.sourceMessageId && copy.sourceMessageId === statement.sourceMessageId) return false;
  return saidAt(copy) <= statement.at && mayTakePlaceOf(statement, copy)
    && otherSaidSince(db, hasFts, copy, statement.at, statement.sourceMessageId);
}

export interface SaidAgain {
  /** The current copies the statement is to replace. */
  replace: RetainedFact[];
  /** The user's own copy, which stays as it is: nothing proves they say it again. */
  kept?: RetainedFact;
}

/**
 * What a statement said again (`said`, the fact that already says it) does to its
 * current copies. Nothing when nothing was said since, or a copy stands higher than
 * the statement. Without `said`, no copy stands as high as the statement, and it
 * replaces the one that would keep it out: there is one current row for a kind, text
 * and entities.
 */
export function copiesToReplace(
  db: Db, hasFts: boolean, statement: Statement & { kind?: FactKind; at: number; sourceMessageId?: string }, said: RetainedFact | undefined,
  ownerSays?: OwnerSays,
): SaidAgain {
  const near = findResolverCandidates(db, hasFts, statement.content, statement.entities, POOL);
  const copies = factsById(db, near.filter((c) => c.id !== said?.id && repeatsFact(c.content, statement)).map((c) => c.id));
  const replaced = said ? [said, ...copies] : copies.filter((copy) =>
    copy.kind === statement.kind && copy.content === statement.content && JSON.stringify(copy.entities) === JSON.stringify(statement.entities));
  if (said && !saidAgain(db, hasFts, said, statement)) return { replace: [] };
  if (!replaced.every((copy) => mayTakePlaceOf(statement, copy))) return { replace: [] };
  const kept = replaced.find(mayBeTheirs);
  return kept && !ownerSays?.() ? { replace: [], kept } : { replace: replaced };
}

/** The kind of the fact that replaces `copies`: a rule among them stays a rule. */
export const kindOfReplacing = (copies: RetainedFact[], kind: FactKind): FactKind => (copies.some((copy) => copy.kind === "opinion") ? "opinion" : kind);

/** The current facts, other than `old`, with the text a correction gives `old`. */
export function copiesOfText(db: Db, hasFts: boolean, content: string, old: RetainedFact): RetainedFact[] {
  const near = findResolverCandidates(db, hasFts, content, old.entities, POOL, { excludeId: old.id });
  return factsById(db, near.filter((c) => repeatsFact(content, c)).map((c) => c.id));
}

/** Save a statement in place of its current `copies`. One current row may hold a text, so
 *  they end first, naming the row `insert` is about to write; all of it or none. */
export function replaceCopies<T extends { id?: number }>(
  db: Db, copies: RetainedFact[], by: { by: InvalidationActor; replacing?: ReplacingStatement }, insert: () => T | undefined,
): T | undefined {
  const refused = new Error("a copy could not be replaced");
  try {
    return db.transaction(() => {
      const next = (db.prepare("SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'facts'), 0), COALESCE((SELECT MAX(id) FROM facts), 0)) + 1 AS id").get() as { id: number }).id;
      for (const copy of copies) {
        if (!invalidateFact(db, copy.id!, { ...by, reason: `superseded by #${next}: said again`, replacedBy: next })) throw refused;
      }
      const saved = insert();
      if (saved?.id !== next) throw refused;
      return saved;
    })();
  } catch (e) {
    if (e === refused) return undefined;
    throw e;
  }
}

/** Whether the user is proven to say the new statement (promotion-gate.ts
 *  ownerSaysExactly). `wholeRule`: what it would end is its exact opposite. */
export type OwnerSays = (wholeRule?: boolean) => boolean;

/** The words a fact with the opposite of `fact` may be found by: its verb may have
 *  another ending ("smokes", "doesn't smoke"). */
function searchWords(fact: RetainedFact): string {
  const bare = fact.content.split(/\s+/).filter((word) => /[a-z]s$/i.test(word)).flatMap((word) => [word.slice(0, -1), word.replace(/ies$/i, "y"), word.replace(/es$/i, "")]);
  return [...deniedBy(fact), ...bare, fact.content].join(" ");
}

function oppositesOf(db: Db, hasFts: boolean, fact: RetainedFact, ownerSays?: OwnerSays): RetainedFact[] {
  const near = findResolverCandidates(db, hasFts, searchWords(fact), fact.entities, POOL, { excludeId: fact.id });
  return factsById(db, near.map((c) => c.id)).filter((other) => {
    const events = [fact, other].filter((one) => one.kind === "experience").length;
    // What happened once is not undone by what happened another time.
    if (events === 0 && areOpposites(fact, other)) return true;
    return events < 2 && (isExactOpposite(fact.content, other.content) || isExactOpposite(other.content, fact.content)) && !!ownerSays?.(true);
  });
}

/** `correction` says all of `statement` and more, so it may only have added to it. */
function onlyAdds(correction: string, statement: string): boolean {
  const words = new Set(sameTextKey(correction, true).split(" "));
  return sameTextKey(statement, true).split(" ").every((word) => words.has(word));
}

/** The current facts on record as having shown false what `fact` now says again. What
 *  corrected such a correction is not among them: it need not deny the statement. */
function correctionsOf(db: Db, hasFts: boolean, fact: RetainedFact): RetainedFact[] {
  const ended = findResolverCandidates(db, hasFts, fact.content, fact.entities, POOL, { excludeId: fact.id, replaced: true });
  const left = factsById(db, ended.filter((c) => repeatsFact(c.content, fact)).map((c) => c.id)).map((at) => ({ at, corrects: false }));
  const seen = new Set<number>([fact.id!]);
  const current: RetainedFact[] = [];
  for (let step = left.pop(); step; step = left.pop()) {
    const { at, corrects } = step;
    if (seen.has(at.id!)) continue;
    seen.add(at.id!);
    if (at.validTo == null) { if (corrects) current.push(at); continue; }
    const [next] = at.invalidatedBy == null ? [] : factsById(db, [at.invalidatedBy]);
    const reason = at.invalidationReason ?? "";
    if (next && SAID_AGAIN.test(reason)) left.push({ at: next, corrects });
    else if (next && !corrects && CORRECTED.test(reason)) left.push({ at: next, corrects: true });
  }
  return current.filter((c) => !repeatsFact(c.content, fact) && !onlyAdds(c.content, fact.content));
}

export interface EndCorrectedBy {
  by: InvalidationActor;
  replacing?: ReplacingStatement;
  /** Whether the save proves the user says exactly `fact`. Absent: not proven. */
  ownerSays?: OwnerSays;
  /** The message `fact` is saved from, where its row does not say yet. */
  sourceMessageId?: string;
}

/** End every current fact `fact` corrects; the facts ended. A resolver's end is also
 *  checked against when the statement was made (resolverMayEnd). */
export function endCorrected(db: Db, hasFts: boolean, fact: RetainedFact, by: EndCorrectedBy): RetainedFact[] {
  const { ownerSays, sourceMessageId, ...ending } = by;
  const messages = [fact.sourceMessageId, sourceMessageId];
  const mayEnd = (old: RetainedFact) => mayTakePlaceOf(fact, old) && saidAt(old) <= saidAt(fact)
    && !(old.sourceMessageId && messages.includes(old.sourceMessageId))
    && !endUndone(db, old.id!, fact.id, by.replacing?.savedAt)
    && (!mayBeTheirs(old) || !!ownerSays?.());
  const end = (facts: RetainedFact[], why: string) => factsById(db, facts.filter((old) => mayEnd(old)
    && invalidateFact(db, old.id!, { ...ending, reason: `superseded by #${fact.id}: ${why}`, replacedBy: fact.id })).map((old) => old.id!));
  return [
    ...end(oppositesOf(db, hasFts, fact, ownerSays), "the opposite was said"),
    ...end(correctionsOf(db, hasFts, fact), "what it had corrected was said again"),
  ];
}

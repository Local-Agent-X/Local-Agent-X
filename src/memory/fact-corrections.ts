/**
 * What a new statement does to the facts already stored: which copy of it is
 * said again after something else was, and which current facts it corrects.
 * One answer for every way a fact is saved: remember and update_fact
 * (index-facts-mutate.ts), background extraction (index-facts.ts retainSmart)
 * and the sweeps over stored facts (supersede-sweep.ts).
 *
 * The newest statement is the current one, and which is newest is read from the
 * facts' own times. So a statement said again after another that may correct it
 * is a new fact replacing its old copy: kept as the old copy, "prefers tea" said
 * after "prefers coffee" looked older than the coffee, and the sweep ended it.
 *
 * A fact is ended here on two grounds only, neither a likeness:
 * - it says the opposite of the statement (fact-opposites.ts);
 * - it is on record as having corrected this very statement, and the statement
 *   has now been made again.
 * Whatever neither shows stays current beside the statement, for the resolver.
 */
import type Database from "better-sqlite3";
import type { FactKind, RetainedFact } from "./types.js";
import type { Statement } from "./fact-repeats.js";
import { rowToFact } from "./utils.js";
import { findResolverCandidates } from "./resolver-candidates.js";
import { invalidateFact, repeatsFact, sameTextKey, type InvalidationActor, type ReplacingStatement } from "./index-facts-invalidate.js";
import { isUserReported, standsAsHigh } from "./fact-provenance-label.js";
import { areOpposites, deniedBy } from "./fact-opposites.js";
import { hasNegation } from "./contradiction-sweep.js";

type Db = InstanceType<typeof Database>;
type Origin = { sourceFile: string; provenance?: string | null };

/** Facts compared with a statement: as many as the contradiction pass reads. */
const POOL = 50;

/** Reasons on record that say the replacing fact corrected the ended one. A
 *  resolver's or the sweep's "superseded" may be a refinement, both still true. */
const CORRECTED = /^superseded by (?:remember )?#?\d+: (?:agent update_fact$|said to be false: |the opposite was said$|what it had corrected was said again$)/;
/** The contradiction pass goes by shared words; between two rules only, as there. */
const CONTRADICTED = /^superseded by remember #\d+: auto-detected contradiction/;
/** The replacing fact has the ended one's text. */
const SAID_AGAIN = /^(?:superseded by #\d+: said again$|repeats #\d+ )/;

/** When a fact was said, as far as is known. */
const saidAt = (fact: RetainedFact): number => fact.occurredAt ?? fact.timestamp;

function factsById(db: Db, ids: number[]): RetainedFact[] {
  const byId = db.prepare("SELECT * FROM facts WHERE id = ?");
  return ids.flatMap((id) => { const row = byId.get(id) as Record<string, unknown> | undefined; return row ? [rowToFact(row)] : []; });
}

/** Whether a statement of origin `newer` may stand where `older` stood: the user's word,
 *  and one of no recorded origin, gives way only to the user's. */
export function mayTakePlaceOf(newer: Origin, older: Origin): boolean {
  return standsAsHigh(newer, older) && (older.provenance != null || isUserReported(newer));
}

/** Whether a fact that may be about the same thing (a resolver candidate, so one it could
 *  be judged against) was said after `copy` and no later than `until`. Facts of `copy`'s own
 *  message, or of the one being saved, do not count: a message says all of its facts at once. */
export function otherSaidSince(db: Db, hasFts: boolean, copy: RetainedFact, until: number, sourceMessageId?: string): boolean {
  const near = findResolverCandidates(db, hasFts, copy.content, copy.entities, POOL, { excludeId: copy.id });
  return factsById(db, near.map((c) => c.id)).some((other) =>
    !repeatsFact(other.content, copy)
    && (saidAt(other) > saidAt(copy) || (saidAt(other) === saidAt(copy) && other.id! > copy.id!))
    && saidAt(other) <= until
    && !(other.sourceMessageId && [copy.sourceMessageId, sourceMessageId].includes(other.sourceMessageId)));
}

/** Whether `copy`, a current fact with the statement's words, is to be replaced by it. */
export function saidAgain(db: Db, hasFts: boolean, copy: RetainedFact, statement: Origin & { at: number; sourceMessageId?: string }): boolean {
  if (statement.sourceMessageId && copy.sourceMessageId === statement.sourceMessageId) return false;
  return saidAt(copy) <= statement.at && mayTakePlaceOf(statement, copy)
    && otherSaidSince(db, hasFts, copy, statement.at, statement.sourceMessageId);
}

/**
 * The current copies a statement is to replace, being said again (`said`, the fact
 * that already says it). None when the save changes nothing: nothing was said since,
 * or a copy stands higher than the statement. Without `said`, no copy stands as high
 * as the statement, and it replaces the one that would keep it out: there is one
 * current row for a kind, text and entities.
 */
export function copiesToReplace(
  db: Db, hasFts: boolean, statement: Statement & { kind?: FactKind; at: number; sourceMessageId?: string }, said: RetainedFact | undefined,
): RetainedFact[] {
  const near = findResolverCandidates(db, hasFts, statement.content, statement.entities, POOL);
  const copies = factsById(db, near.filter((c) => c.id !== said?.id && repeatsFact(c.content, statement)).map((c) => c.id));
  const replaced = said ? [said, ...copies] : copies.filter((copy) =>
    copy.kind === statement.kind && copy.content === statement.content && JSON.stringify(copy.entities) === JSON.stringify(statement.entities));
  if (said && !saidAgain(db, hasFts, said, statement)) return [];
  return replaced.every((copy) => mayTakePlaceOf(statement, copy)) ? replaced : [];
}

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

/** The words a fact with the opposite of `content` may be found by: its verb may have
 *  another ending ("smokes", "doesn't smoke"). */
function searchWords(content: string): string {
  const bare = content.split(/\s+/).filter((word) => /[a-z]s$/i.test(word)).flatMap((word) => [word.slice(0, -1), word.replace(/ies$/i, "y"), word.replace(/es$/i, "")]);
  return [...deniedBy(content), ...bare, content].join(" ");
}

function oppositesOf(db: Db, hasFts: boolean, fact: RetainedFact): RetainedFact[] {
  // What happened once is not undone by what happened another time.
  if (fact.kind === "experience") return [];
  const near = findResolverCandidates(db, hasFts, searchWords(fact.content), fact.entities, POOL, { excludeId: fact.id });
  return factsById(db, near.filter((c) => c.kind !== "experience" && areOpposites(fact.content, c.content)).map((c) => c.id));
}

/** `correction` says all of `statement` and more, so it may only have added to it. */
function onlyAdds(correction: string, statement: string): boolean {
  const words = new Set(sameTextKey(correction, true).split(" "));
  return sameTextKey(statement, true).split(" ").every((word) => words.has(word)) && !areOpposites(correction, statement);
}

const isRule = (kind: FactKind): boolean => kind === "opinion";

/** The current facts on record as having corrected what `fact` now says again, directly
 *  or by correcting that correction. */
function correctionsOf(db: Db, hasFts: boolean, fact: RetainedFact): RetainedFact[] {
  const ended = findResolverCandidates(db, hasFts, fact.content, fact.entities, POOL, { excludeId: fact.id, replaced: true });
  const left = factsById(db, ended.filter((c) => repeatsFact(c.content, fact)).map((c) => c.id));
  const seen = new Set<number>([fact.id!]);
  const current: RetainedFact[] = [];
  for (let at = left.pop(); at; at = left.pop()) {
    if (seen.has(at.id!)) continue;
    seen.add(at.id!);
    if (at.validTo == null) { current.push(at); continue; }
    const [next] = at.invalidatedBy == null ? [] : factsById(db, [at.invalidatedBy]);
    const reason = at.invalidationReason ?? "";
    if (next && (CORRECTED.test(reason) || SAID_AGAIN.test(reason) || (CONTRADICTED.test(reason) && isRule(at.kind) && isRule(next.kind)))) left.push(next);
  }
  return current.filter((c) => !repeatsFact(c.content, fact) && !onlyAdds(c.content, fact.content));
}

export interface EndCorrectedBy {
  by: InvalidationActor;
  replacing?: ReplacingStatement;
  /** Whether the user is on record as saying `fact` against this prohibition. Absent: not known, so it stands. */
  overrules?: (prohibition: string) => boolean;
}

/** End every current fact the just-saved `fact` corrects; the facts ended. A resolver's
 *  end is also checked against when the statement was made (resolverMayEnd). */
export function endCorrected(db: Db, hasFts: boolean, fact: RetainedFact, by: EndCorrectedBy): RetainedFact[] {
  const { overrules, ...ending } = by;
  // A prohibition among the rules outlasts its opposite unless the user is on
  // record as saying that opposite (promotion-gate.ts saidAgainst): a save that
  // only quotes them, out of a question or a denial, retires none.
  const stands = (old: RetainedFact) => isRule(old.kind) && hasNegation(old.content) && !hasNegation(fact.content) && !overrules?.(old.content);
  const end = (facts: RetainedFact[], why: string) => factsById(db, facts.filter((old) => !stands(old) && mayTakePlaceOf(fact, old)
    && saidAt(old) <= saidAt(fact)
    && invalidateFact(db, old.id!, { ...ending, reason: `superseded by #${fact.id}: ${why}`, replacedBy: fact.id })).map((old) => old.id!));
  return [
    ...end(oppositesOf(db, hasFts, fact), "the opposite was said"),
    ...end(correctionsOf(db, hasFts, fact), "what it had corrected was said again"),
  ];
}

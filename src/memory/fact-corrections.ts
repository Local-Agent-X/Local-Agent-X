/**
 * What a new statement does to the facts already stored: which copy of it is
 * said again after something else was, and which current facts it corrects.
 * One answer for every way a fact is saved: remember and update_fact
 * (index-facts-mutate.ts), background extraction (retain-smart.ts)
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
 * besides that the user now says the new statement (`ownerSays`, which is
 * owner-proof.ts ownerNowSays: their message is it word for word, or a model judged
 * that it says it, and then the reason on record says so). A quote found somewhere in their message is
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
import { rowToFact, slugify } from "./utils.js";
import { findResolverCandidates } from "./resolver-candidates.js";
import { invalidateFact, repeatsFact, sameTextKey, factSaidAt, lastSaidAt, mayBeTheirs, SAID_AGAIN, type InvalidationActor, type ReplacingStatement } from "./index-facts-invalidate.js";
import { isUserReported, standsAsHigh } from "./fact-provenance-label.js";
import { areOpposites, deniedBy } from "./fact-opposites.js";
import { areRuleAndBan, inheritRefused, isRuleForAssistant, noteRefused } from "./fact-standoffs.js";
import { mayBeChangedRule, saysOtherLanguage } from "./rule-change.js";
import { endUndone, undoneEndAt } from "./fact-events.js";
import { wordsApart } from "./owner-clause.js";
import { JUDGED } from "./owner-judged.js";
import type { ProvenNow } from "./owner-proof.js";

type Db = InstanceType<typeof Database>;
type Origin = { sourceFile: string; provenance?: string | null };

/** Facts compared with a statement: as many as the contradiction pass reads. */
const POOL = 50;

/** Reasons on record that say the replacing fact showed the ended one to be false. Any
 *  other "superseded", update_fact's too, may be a refinement, both still true. */
const CORRECTED = /^superseded by #?\d+(?: \(judged [^)]*\))?: (?:said to be false: |the opposite was said$|what it had corrected was said again$)/;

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
 *  message, or of the one being saved, do not count: a message says all of its facts at once.
 *  A fact whose end the user undid after `copy` was saved was said again by that undo. */
export function otherSaidSince(db: Db, hasFts: boolean, copy: RetainedFact, until: number, sourceMessageId?: string): boolean {
  const near = findResolverCandidates(db, hasFts, copy.content, copy.entities, POOL, { excludeId: copy.id });
  const since = factSaidAt(db, copy);
  const later = (other: RetainedFact) => { const at = factSaidAt(db, other); return at > since ? at <= until : at === since && other.id! > copy.id!; };
  return factsById(db, near.map((c) => c.id)).some((other) =>
    !repeatsFact(other.content, copy)
    && (later(other)
      || (endUndone(db, other.id!, copy.id) && undoneEndAt(db, other.id!)! <= until))
    && !(other.sourceMessageId && [copy.sourceMessageId, sourceMessageId].includes(other.sourceMessageId)));
}

/** Whether `copy`, a current fact with the statement's words, is to be replaced by it. */
export function saidAgain(db: Db, hasFts: boolean, copy: RetainedFact, statement: Origin & { at: number; sourceMessageId?: string }): boolean {
  if (statement.sourceMessageId && copy.sourceMessageId === statement.sourceMessageId) return false;
  return factSaidAt(db, copy) <= statement.at && mayTakePlaceOf(statement, copy)
    && otherSaidSince(db, hasFts, copy, statement.at, statement.sourceMessageId);
}

/** The user said a current fact again, word for word, at `at`, with nothing said since it that
 *  it would have to take the place of: that is when it was last said, and proven to be. */
export function noteSaidAgain(db: Db, fact: RetainedFact, at: number | undefined): void {
  if (at === undefined) return;
  db.prepare("UPDATE facts SET timestamp = MAX(timestamp, ?), last_updated = MAX(?, last_updated + 1), order_proven_at = CASE WHEN timestamp <= ? THEN NULL ELSE MAX(order_proven_at, ?) END, proven_at = MAX(COALESCE(proven_at, 0), ?) WHERE id = ? AND valid_to IS NULL AND (timestamp < ? OR COALESCE(proven_at, 0) < ?)").run(at, at, at, at, at, fact.id, at, at);
}

/** From when a statement that takes the place of `copies` on a model's reading stands among
 *  the others: just before the last of them was said. */
export const provenBefore = (db: Db, copies: RetainedFact[]): number => Math.max(...copies.map((copy) => copy.orderProvenAt ?? factSaidAt(db, copy) - 1));

export interface SaidAgain {
  /** The current copies the statement is to replace. */
  replace: RetainedFact[];
  /** The user's own copy, which stays as it is: nothing proves they say it again. */
  kept?: RetainedFact;
  /** What the user said since that copy: which of them stands is theirs to say. */
  against?: RetainedFact[];
  /** What shows that they do say it again, where a copy is theirs. */
  proof?: ProvenNow;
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
  if (!kept) return { replace: replaced };
  const others = factsById(db, near.map((c) => c.id)).filter((other) => !repeatsFact(other.content, statement));
  const wholeRule = others.some((other) => areRuleAndBan(statement.content, other.content));
  const outranked = others.filter((other) => mayBeTheirs(other) && !(other.sourceMessageId && other.sourceMessageId === statement.sourceMessageId));
  const proof = ownerSays?.(wholeRule, { apart: wordsApart(statement.content, others.map((other) => other.content)), latest: Math.max(0, ...[...outranked, ...replaced.filter(mayBeTheirs)].map((other) => lastSaidAt(db, other))) });
  return proof ? { replace: replaced, proof } : { replace: [], kept, against: outranked.filter((other) => factSaidAt(db, other) >= factSaidAt(db, kept)) };
}

/** The kind of the fact that replaces `copies`: a rule among them stays a rule. */
export const kindOfReplacing = (copies: RetainedFact[], kind: FactKind): FactKind => (copies.some((copy) => copy.kind === "opinion") ? "opinion" : kind);

/** How sure the fact that replaces `copies` is. As sure as the user's own copy was: saying a
 *  thing again does not say how sure it is, and a save that names no confidence comes with
 *  the most there is, which would undo what the evidence since had made of it. A model's
 *  copy was capped as a guess, so there the save's own counts when it is higher. */
export const confidenceOfReplacing = (copies: RetainedFact[], stated: number): number =>
  copies.find(mayBeTheirs)?.confidence ?? Math.max(stated, ...copies.map((copy) => copy.confidence));

/**
 * A correction is still about what the fact it replaces was about, so it keeps
 * that fact's entities as well as any its own wording yields. Entities are
 * derived from the text, and a lowercase name never links ("reta" in "Peter
 * uses a 50 mg reta vial"), so an update left the user's dose record off the
 * reta page and name recall never showed it again (2026-10-21, found 11-08).
 */
export function inheritEntities<T extends RetainedFact>(db: Db, fact: T, from: string[]): T {
  const entities = [...new Set([...fact.entities, ...from])];
  if (entities.length === fact.entities.length) return fact;
  db.prepare("UPDATE facts SET entities = ? WHERE id = ?").run(JSON.stringify(entities), fact.id);
  const mention = db.prepare("INSERT OR IGNORE INTO entity_mentions (fact_id, entity_slug) VALUES (?, ?)");
  for (const e of entities) {
    const slug = slugify(e);
    if (slug) mention.run(fact.id, slug);
  }
  return { ...fact, entities };
}

/** `fact` with what its `copies` knew and its own save does not say: what they are filed
 *  under, the date of the event, the evidence, the user's words. Its time stays its own
 *  (factSaidAt), and so does the message it is from. */
function inheritKnown<T extends RetainedFact>(db: Db, fact: T, copies: RetainedFact[]): T {
  const quoted = fact.userQuote ? fact : copies.find((copy) => copy.userQuote) ?? fact;
  const evidence = (of: "evidenceFor" | "evidenceAgainst") => [...new Set([...copies.flatMap((copy) => copy[of]), ...fact[of]])];
  const known = {
    ...inheritEntities(db, fact, copies.flatMap((copy) => copy.entities)),
    occurredAt: fact.occurredAt ?? copies.find((copy) => copy.occurredAt != null)?.occurredAt ?? null,
    evidenceFor: evidence("evidenceFor"), evidenceAgainst: evidence("evidenceAgainst"),
    userQuote: quoted.userQuote ?? null, userQuoteHeard: quoted.userQuoteHeard ?? false,
  };
  inheritRefused(db, fact.id!, copies.map((copy) => copy.id!));
  db.prepare("UPDATE facts SET occurred_at = ?, evidence_for = ?, evidence_against = ?, user_quote = ?, user_quote_heard = ? WHERE id = ?")
    .run(known.occurredAt, JSON.stringify(known.evidenceFor), JSON.stringify(known.evidenceAgainst), known.userQuote, known.userQuoteHeard ? 1 : null, fact.id);
  return known;
}

/** The current facts, other than `old`, with the text a correction gives `old`. */
export function copiesOfText(db: Db, hasFts: boolean, content: string, old: RetainedFact): RetainedFact[] {
  const near = findResolverCandidates(db, hasFts, content, old.entities, POOL, { excludeId: old.id });
  return factsById(db, near.filter((c) => repeatsFact(content, c)).map((c) => c.id));
}

/** Save a statement in place of its current `copies`. One current row may hold a text, so
 *  they end first, naming the row `insert` is about to write, which keeps what they knew
 *  (inheritKnown); all of it or none. Where a model's reading is the proof that they say it
 *  again, what was said since the copies stays the user's to end (orderProvenAt), and it is
 *  proven as of no later than those were. */
export function replaceCopies<T extends RetainedFact>(
  db: Db, copies: RetainedFact[], by: { by: InvalidationActor; replacing?: ReplacingStatement; proof?: ProvenNow }, insert: () => T | undefined,
): T | undefined {
  const refused = new Error("a copy could not be replaced");
  try {
    return db.transaction(() => {
      const next = (db.prepare("SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'facts'), 0), COALESCE((SELECT MAX(id) FROM facts), 0)) + 1 AS id").get() as { id: number }).id;
      for (const copy of copies) {
        if (!invalidateFact(db, copy.id!, { ...by, reason: `superseded by #${next}${by.proof?.judged ? JUDGED : ""}: said again`, replacedBy: next })) throw refused;
      }
      const saved = insert();
      if (saved?.id !== next) throw refused;
      const known = inheritKnown(db, saved, copies);
      if (!by.proof?.judged) return known;
      const [orderProvenAt, provenAt] = [provenBefore(db, copies), Math.max(0, ...copies.map((copy) => copy.provenAt ?? 0)) || null];
      db.prepare("UPDATE facts SET order_proven_at = ?, proven_at = ? WHERE id = ?").run(orderProvenAt, provenAt, next);
      return { ...known, orderProvenAt, provenAt };
    })();
  } catch (e) {
    if (e === refused) return undefined;
    throw e;
  }
}

/** What proves that the user now says the new statement (owner-proof.ts
 *  provenNow). `wholeRule`: what it would end is its exact opposite. `apart`: it ends
 *  nothing, only an older copy of itself, and these words tell it from what was said since.
 *  `latest`: when the newest fact it would end or outrank was said. */
export type OwnerSays = (wholeRule?: boolean, hangs?: { apart?: readonly string[]; latest?: number }) => ProvenNow | undefined;

/** The words a fact with the opposite of `fact` may be found by: its verb may have
 *  another ending ("smokes", "doesn't smoke"). */
function searchWords(fact: RetainedFact): string {
  const bare = fact.content.split(/\s+/).filter((word) => /[a-z]s$/i.test(word)).flatMap((word) => [word.slice(0, -1), word.replace(/ies$/i, "y"), word.replace(/es$/i, "")]);
  return [...deniedBy(fact), ...bare, fact.content].join(" ");
}

function oppositesOf(db: Db, hasFts: boolean, fact: RetainedFact): RetainedFact[] {
  const near = findResolverCandidates(db, hasFts, searchWords(fact), fact.entities, POOL, { excludeId: fact.id });
  return factsById(db, near.map((c) => c.id)).filter((other) => {
    const events = [fact, other].filter((one) => one.kind === "experience").length;
    // What happened once is not undone by what happened another time.
    if (events === 0 && areOpposites(fact, other)) return true;
    return areRuleAndBan(fact.content, other.content) && (events < 2 || isRuleForAssistant(db, fact) || isRuleForAssistant(db, other));
  });
}

/** The rules for the agent that `fact`, another one, changes by `is` (rule-change.ts). */
function changedRulesOf(db: Db, hasFts: boolean, fact: RetainedFact, is: (a: string, b: string) => boolean): RetainedFact[] {
  const near = findResolverCandidates(db, hasFts, fact.content, fact.entities, POOL, { excludeId: fact.id });
  return factsById(db, near.map((c) => c.id)).filter((other) => isRuleForAssistant(db, other) && is(fact.content, other.content));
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

/** One that stays though `fact` goes against it. `mayHold`: both may well hold (mayBeChangedRule). */
export type StayingFact = RetainedFact & { mayHold?: boolean };

export interface EndCorrectedBy {
  by: InvalidationActor;
  replacing?: ReplacingStatement;
  /** Whether the save proves the user says exactly `fact`. Absent: not proven. */
  ownerSays?: OwnerSays;
  /** The message `fact` is saved from, where its row does not say yet. */
  sourceMessageId?: string;
  /** Takes the user's own statements that `fact` denies and that stay. */
  stays?: StayingFact[];
}

/** End every current fact `fact` corrects; the facts ended. A resolver's end is also
 *  checked against when the statement was made (resolverMayEnd). */
export function endCorrected(db: Db, hasFts: boolean, fact: RetainedFact, by: EndCorrectedBy): RetainedFact[] {
  const { ownerSays, sourceMessageId, stays, ...ending } = by;
  const messages = [fact.sourceMessageId, sourceMessageId];
  const sameMessage = (old: RetainedFact) => !!old.sourceMessageId && messages.includes(old.sourceMessageId);
  const outranks = (old: RetainedFact) => mayTakePlaceOf(fact, old) && factSaidAt(db, old) <= factSaidAt(db, fact);
  const endable = (old: RetainedFact) => outranks(old) && !sameMessage(old) && !endUndone(db, old.id!, fact.id, by.replacing?.savedAt);
  const refused: number[] = [];
  const end = (facts: RetainedFact[], why: string) => factsById(db, facts.filter((old) => {
    const ban = areRuleAndBan(fact.content, old.content);
    // Something of the user's stands against it and no proof would do: only noted.
    if (mayBeTheirs(old) && !sameMessage(old) && !outranks(old)) ownerSays?.(ban, { latest: Infinity });
    const hangs = ban || mayBeTheirs(old);
    const proof = hangs && endable(old) ? ownerSays?.(ban, { latest: lastSaidAt(db, old) }) : undefined;
    const ended = endable(old) && (!hangs || !!proof) && invalidateFact(db, old.id!, { ...ending, proof, reason: `superseded by #${fact.id}${proof?.judged ? JUDGED : ""}: ${why}`, replacedBy: fact.id });
    // Two things one message says stay too, and the user is asked all the same.
    if (!ended && mayBeTheirs(old)) {
      stays?.push(old);
      // Extraction has nobody to ask, so there the resolver settles it.
      if (ownerSays && ending.by !== "resolver") refused.push(old.id!);
    }
    return ended;
  }).map((old) => old.id!));
  const ended = [
    ...end(oppositesOf(db, hasFts, fact), "the opposite was said"),
    ...end(changedRulesOf(db, hasFts, fact, saysOtherLanguage), "the rule was changed"),
    ...end(correctionsOf(db, hasFts, fact), "what it had corrected was said again"),
  ];
  // Whether it changed at all is a guess, which ends nothing: the user is asked, or with
  // nobody there to ask it is the resolver's to judge.
  const maybe = ownerSays && ending.by !== "resolver" ? changedRulesOf(db, hasFts, fact, mayBeChangedRule).filter(mayBeTheirs) : [];
  stays?.push(...maybe.map((old) => ({ ...old, mayHold: true })));
  noteRefused(db, fact.id!, [...refused, ...maybe.map((old) => old.id!)]);
  return ended;
}

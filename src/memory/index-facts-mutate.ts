import type Database from "better-sqlite3";
import type { FactKind, RetainedFact } from "./types.js";
import { DEFAULT_MEMORY_CONFIG } from "./types.js";
import { escapeLike, parseFactLine, rowToFact, slugify } from "./utils.js";
import { retain, invalidateFact, sameTextBacked, sourceToStore } from "./index-facts.js";
import { backgroundMayEnd } from "./index-facts-invalidate.js";
import { endUndone } from "./fact-events.js";
import { isUserReported } from "./fact-provenance-label.js";
import { findContradictions } from "./contradiction-sweep.js";
import { isExactOpposite } from "./fact-opposites.js";
import { findRepeatOf } from "./fact-repeats.js";
import { copiesOfText, copiesToReplace, endCorrected, kindOfReplacing, mayTakePlaceOf, replaceCopies, sayLater } from "./fact-corrections.js";
import { deriveEntitySlugs, loadKnownEntitySlugs } from "./entity-derive.js";

import { createLogger } from "../logger.js";
import { assertMemoryPromotionAllowed, ownerSaysExactly, type MemoryPromotionContext } from "./promotion-gate.js";
const contradictionLogger = createLogger("memory.contradiction");

// Hot-score for prompt injection. Confidence × exponential decay on age.
// At half_life days the score is 0.5×confidence; at 3× half_life it's ~12%.
// We compute this in JS rather than SQL because (a) we already pull a small
// candidate set, (b) the formula is easier to read in code, and (c) reusing
// the existing temporalHalfLifeDays config keeps decay tunable in one place.
function hotScore(fact: RetainedFact, nowMs: number, halfLifeDays: number): number {
  const ageMs = Math.max(0, nowMs - (fact.lastUpdated ?? fact.timestamp));
  const ageDays = ageMs / 86_400_000;
  const decay = Math.exp(-ageDays / halfLifeDays);
  return fact.confidence * decay;
}

// Single-fact agent-facing API. Sits on top of the bulk retain/invalidate
// primitives in index-facts.ts. The bulk path expects parsed bullet lines
// and operates on multiple facts at once; the agent needs plain-English in,
// substring-identified-out, with refusal on ambiguity.

const KIND_PREFIX: Record<FactKind, string> = {
  world: "W",
  experience: "E",
  opinion: "O",
  observation: "S",
};

const BACKGROUND_REFUSAL = "this runs without the user, and the fact is something the user said: only the user can change or forget it";

export interface OneFactResult {
  ok: boolean;
  error?: string;
  matches?: number;
  // First 5 matches' content (truncated), shown when the substring is ambiguous
  // so the agent can pick a more specific one without a separate lookup call.
  preview?: string[];
  fact?: RetainedFact;
  /** remember: `fact` is a current fact that already said this; nothing new was saved. */
  alreadySaved?: boolean;
  /** That fact gained the user's words from this save (index-facts.ts sameTextBacked). */
  gained?: boolean;
  newFactId?: number;
  oldFactId?: number;
  /** The facts this one corrected and ended (fact-corrections.ts), beside `oldFactId`. */
  ended?: RetainedFact[];
  indexFailed?: boolean;
  indexError?: string;
}

function formatBullet(content: string, kind: FactKind, confidence: number): string {
  // A fact is ONE line by invariant: retain() is a line-oriented bullet
  // parser, so an interior newline in model-controlled content would smuggle
  // extra "- X(c=...)" rows past the per-fact gate — forged kind/confidence
  // rows the caller never reports. Collapse newline runs to a single space
  // BEFORE the bullet is assembled.
  return `- ${KIND_PREFIX[kind]}(c=${confidence.toFixed(2)}) ${content.trim().replace(/\s*[\r\n]+\s*/g, " ")}`;
}

// Backstop for the single-line invariant that survives future format drift:
// if a bullet somehow still spans lines, refuse BEFORE retain() can parse
// attacker-shaped extra rows out of it. Nothing is written on this path.
function bulletSpansLines(bullet: string): boolean {
  return bullet.includes("\n");
}

export function rememberFact(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  content: string,
  opts?: { kind?: FactKind; confidence?: number; sourceFile?: string; promotion?: MemoryPromotionContext; sourceMessageId?: string; by?: "agent" | "background" }
): OneFactResult {
  const trimmed = content.trim();
  if (trimmed.length < 3) return { ok: false, error: "content too short (min 3 chars)" };

  const confidence = opts?.confidence ?? 1.0;
  let bullet = formatBullet(trimmed, opts?.kind ?? "observation", confidence);
  if (bulletSpansLines(bullet)) {
    return { ok: false, error: "fact must be a single line (one fact per remember call)" };
  }
  // A current fact that already says this, word for word, is the answer: such
  // copies are what filled memory with repeats (fact-repeats.ts). It is
  // reinforced, as a fact that came up again, and nothing new is saved; unless
  // something else was said since, and saying it again makes it the newest: a new
  // fact in its place, or, where the save does not prove the user says exactly
  // this, their old fact at a new time (fact-corrections.ts). A job without the user says nothing again: it reads
  // old transcripts.
  const sourceFile = opts?.sourceFile ?? "agent-tool";
  const entities = deriveEntitySlugs(trimmed, [], loadKnownEntitySlugs(db));
  const source = sourceToStore(sourceFile, opts?.promotion);
  const asStored = parseFactLine(bullet.slice(2))?.content ?? trimmed;
  const same = sameTextBacked(db, asStored, source, opts?.promotion);
  const statement = { content: asStored, entities, provenance: opts?.promotion?.origin ?? null, sourceFile: source.sourceFile };
  const said = same?.fact ?? findRepeatOf(db, hasFts, statement);
  const ownerSays = () => ownerSaysExactly(opts?.promotion, asStored);
  const { replace: copies, renew } = opts?.by === "background" ? { replace: [], renew: undefined }
    : copiesToReplace(db, hasFts, { ...statement, kind: opts?.kind ?? "observation", at: Date.now(), sourceMessageId: opts?.sourceMessageId }, said, ownerSays);
  if (said?.id !== undefined && copies.length === 0) {
    // The save was asked for and answered: its capability is checked and spent
    // here exactly as retain() would, so a replay is refused the same way.
    assertMemoryPromotionAllowed(bullet, opts?.promotion?.target ?? "memory:retain", opts?.promotion);
    const gained = same?.gain?.();
    const now = Date.now();
    const renewed = renew?.id === said.id && sayLater(db, said, now) ? { timestamp: now } : {};
    reinforceFacts(db, [said.id]);
    const fact = { ...(gained ?? said), ...renewed };
    const ended = opts?.by === "background" ? [] : endCorrected(db, hasFts, fact, { by: "agent", ownerSays, sourceMessageId: opts?.sourceMessageId });
    autoInvalidateContradicting(db, fact, opts?.by ?? "agent", ownerSays, opts?.sourceMessageId, true);
    return { ok: true, fact, alreadySaved: true, ended, ...(gained ? { gained: true } : {}) };
  }
  if (copies.length > 0) bullet = formatBullet(trimmed, kindOfReplacing(copies, opts?.kind ?? copies[0].kind), Math.max(confidence, copies[0].confidence));
  const insert = () => retain(db, hasFts, bullet, sourceFile, 0, opts?.promotion)[0] as RetainedFact | undefined;
  const newFact = copies.length > 0
    ? replaceCopies(db, copies, { by: "agent" }, () => { const fact = insert(); return fact && inheritEntities(db, fact, copies[0].entities); })
    : insert();
  if (!newFact) {
    return { ok: false, error: "fact already exists or failed to insert" };
  }
  const ended = opts?.by === "background" ? [] : endCorrected(db, hasFts, newFact, { by: "agent", ownerSays, sourceMessageId: opts?.sourceMessageId });
  if (newFact.id !== undefined) autoInvalidateContradicting(db, newFact, opts?.by ?? "agent", ownerSays, opts?.sourceMessageId);
  const tagged = newFact as RetainedFact & { indexFailed?: boolean; indexError?: string };
  return {
    ok: true,
    fact: newFact,
    newFactId: newFact.id,
    ended,
    indexFailed: tagged.indexFailed,
    indexError: tagged.indexError,
  };
}

// After inserting a fact, scan live facts that share at least one entity
// (or, if no entities, share a content keyword) and invalidate any that
// contradict the new one. Without this, every "stop X" correction just
// adds a new fact next to the original "do X" — both survive `valid_to
// IS NULL` and both flow into recallRecentFacts, so the model sees both
// rules and picks whichever fits the moment. The Spanish-greeting bug
// in HEART.md is the canonical case.
function autoInvalidateContradicting(
  db: InstanceType<typeof Database>,
  newFact: RetainedFact,
  by: "agent" | "background",
  /** Whether the save proves the user says exactly the new fact: then it may retire an older prohibition. */
  ownerSays: () => boolean,
  /** The message it is saved from: that message's other facts are not older than it. */
  sourceMessageId: string | undefined,
  /** The fact was here already: only a prohibition the user now overrules is ended. */
  onlyOverruled = false,
): void {
  const newId = newFact.id!;
  const candidates = findCandidatesForContradictionCheck(db, newFact)
    .filter((c) => !(sourceMessageId && c.sourceMessageId === sourceMessageId) && !endUndone(db, c.id!, newId));
  if (candidates.length === 0) return;

  // Each older fact is judged against the new one alone, the new one last
  // (findContradictions wants oldest → newest). A save says nothing about two
  // facts that were both here before it: judged together, "likes jazz" ended
  // "eats fish", the user's correction of "never eats fish", because between
  // those two the negation wins. subjectHint resolves implicit subjects
  // ("works at Google" with the entity held out of content).
  // Nobody vets a pair here, so only a prohibition's exact opposite retires it.
  const overrules = (rule: string) => isExactOpposite(newFact.content, rule) && ownerSays();
  const added = { text: newFact.content, payload: newId, subjectHint: newFact.entities[0], overrules };
  const pairs = candidates.flatMap(c => findContradictions([{ text: c.content, payload: c.id!, subjectHint: c.entities[0] }, added]));
  for (const p of pairs) {
    if (p.drop === newId || (onlyOverruled && !p.overruled)) continue; // never invalidate the fact we just inserted
    // A heuristic, not a decision: word overlap plus a negation word anywhere.
    // It may end a fact the user told the agent only between two preference
    // rules ("always greet in Spanish" → "no Spanish greetings"), and only when
    // the save proves the user says exactly the newer one. Saving "In 2014, Odalys texted … and
    // never explained" ended "Odalys is Sam's cousin." (overlap 0.67) in two
    // qwen3.6:27b runs at 9115bd39 — "never" read as a negation of the other.
    const dropped = candidates.find((c) => c.id === p.drop);
    if (dropped && (dropped.provenance == null || isUserReported(dropped))
      && !(dropped.kind === "opinion" && newFact.kind === "opinion" && ownerSays())) continue;
    if (!invalidateFact(db, p.drop, {
      by,
      reason: `superseded by remember #${newId}: auto-detected contradiction (overlap=${p.overlap.toFixed(2)})`,
      replacedBy: newId,
    })) continue;
    contradictionLogger.info(
      `[contradiction] facts: invalidated #${p.drop} ("${candidates.find(c => c.id === p.drop)?.content.slice(0, 60)}") ` +
      `superseded by #${newId} ("${newFact.content.slice(0, 60)}"), overlap=${p.overlap.toFixed(2)}`,
    );
  }
}

// Cheap candidate pool for the contradiction sweep. Entity overlap is the
// strong signal — facts mentioning the same person/project rarely cross
// topic boundaries. Cap at 50 so a noisy entity (e.g. the user's name
// mentioned in hundreds of facts) doesn't make every `remember` O(n).
function findCandidatesForContradictionCheck(
  db: InstanceType<typeof Database>,
  newFact: RetainedFact,
): RetainedFact[] {
  if (!newFact.entities || newFact.entities.length === 0) return [];
  const slugs = newFact.entities.map(e => slugify(e)).filter(Boolean);
  if (slugs.length === 0) return [];
  const placeholders = slugs.map(() => "?").join(",");
  const rows = db.prepare(
    `SELECT DISTINCT f.* FROM facts f
     JOIN entity_mentions em ON em.fact_id = f.id
     WHERE em.entity_slug IN (${placeholders})
       AND f.valid_to IS NULL
       AND f.id != ?
     ORDER BY f.last_updated DESC
     LIMIT 50`
  ).all(...slugs, newFact.id) as Array<Record<string, unknown>>;
  return rows.map(rowToFact);
}

export function findOneFactByContent(
  db: InstanceType<typeof Database>,
  query: string,
  opts?: { includeInvalidated?: boolean }
): { fact?: RetainedFact; matches: number; preview?: string[] } {
  const validFilter = opts?.includeInvalidated ? "" : "AND valid_to IS NULL";
  const rows = db
    .prepare(
      `SELECT * FROM facts WHERE content LIKE ? ESCAPE '\\' ${validFilter} ORDER BY timestamp DESC`
    )
    .all(`%${escapeLike(query)}%`) as Array<Record<string, unknown>>;

  if (rows.length === 0) return { matches: 0 };
  if (rows.length === 1) return { fact: rowToFact(rows[0]), matches: 1 };
  return {
    matches: rows.length,
    preview: rows.slice(0, 5).map((r) => (r.content as string).slice(0, 100)),
  };
}

export function updateFact(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  query: string,
  newContent: string,
  opts?: { kind?: FactKind; confidence?: number; sourceFile?: string; promotion?: MemoryPromotionContext; sourceMessageId?: string; by?: "agent" | "background" }
): OneFactResult {
  const trimmed = newContent.trim();
  if (trimmed.length < 3) return { ok: false, error: "new content too short (min 3 chars)" };

  const found = findOneFactByContent(db, query);
  if (found.matches === 0) {
    return { ok: false, error: `no fact matched "${query}"`, matches: 0 };
  }
  if (found.matches > 1) {
    return {
      ok: false,
      error: `ambiguous: ${found.matches} facts match "${query}". Use a more specific substring.`,
      matches: found.matches,
      preview: found.preview,
    };
  }
  const oldFact = found.fact!;
  const by = opts?.by ?? "agent";
  // Checked before the replacement is saved, so a refused update leaves no
  // second copy behind.
  if (by === "background" && !backgroundMayEnd(db, oldFact.id!)) return { ok: false, error: BACKGROUND_REFUSAL };
  const kind = opts?.kind ?? oldFact.kind;
  const confidence = opts?.confidence ?? oldFact.confidence;
  let bullet = formatBullet(trimmed, kind, confidence);
  if (bulletSpansLines(bullet)) {
    return { ok: false, error: "corrected fact must be a single line" };
  }
  const source = opts?.sourceFile ?? "agent-tool";
  const told = oldFact.provenance == null || isUserReported(oldFact);
  const insert = () => {
    bullet = formatBullet(trimmed, kindOfReplacing(copies, kind), confidence);
    const fact = retain(db, hasFts, bullet, source, 0, opts?.promotion, undefined, told)[0] as RetainedFact | undefined;
    return fact && inheritEntities(db, fact, oldFact.entities);
  };
  const content = parseFactLine(bullet.slice(2))?.content ?? trimmed;
  const ownerSays = () => ownerSaysExactly(opts?.promotion, content);
  // The corrected text may already be a fact of its own (said before the one it
  // corrects, or saved beside it): then this statement replaces that copy too, or,
  // where that is the user's and the save does not prove they say exactly this,
  // the copy stays and takes the corrected fact's place.
  const copies = copiesOfText(db, hasFts, content, oldFact);
  const stored = { sourceFile: sourceToStore(source, opts?.promotion, told).sourceFile, provenance: opts?.promotion?.origin ?? null };
  const replacesAll = by !== "background" && copies.every((copy) => mayTakePlaceOf(stored, copy));
  const theirs = replacesAll && !ownerSays() ? copies.find(isUserReported) : undefined;
  if (theirs) {
    assertMemoryPromotionAllowed(bullet, opts?.promotion?.target ?? "memory:retain", opts?.promotion);
    sayLater(db, theirs, Date.now());
  }
  const newFact = theirs ?? (copies.length > 0 && replacesAll ? replaceCopies(db, copies, { by }, insert) : insert());
  if (!newFact) {
    return { ok: false, error: "new content is duplicate of an existing fact" };
  }
  invalidateFact(db, oldFact.id!, {
    by,
    reason: `superseded by ${newFact.id}: agent update_fact`,
    replacedBy: newFact.id,
  });
  const ended = by === "background" ? [] : endCorrected(db, hasFts, newFact, { by, ownerSays, sourceMessageId: opts?.sourceMessageId });
  return { ok: true, fact: newFact, ...(theirs ? { alreadySaved: true } : {}), newFactId: newFact.id, oldFactId: oldFact.id, ended };
}

/**
 * A correction is still about what the fact it replaces was about, so it keeps
 * that fact's entities as well as any its own wording yields. Entities are
 * derived from the text, and a lowercase name never links ("reta" in "Peter
 * uses a 50 mg reta vial"), so an update left the user's dose record off the
 * reta page and name recall never showed it again (2026-10-21, found 11-08).
 */
function inheritEntities(db: InstanceType<typeof Database>, fact: RetainedFact, from: string[]): RetainedFact {
  const entities = [...fact.entities];
  for (const e of from) if (!entities.includes(e)) entities.push(e);
  if (entities.length === fact.entities.length) return fact;
  db.prepare("UPDATE facts SET entities = ? WHERE id = ?").run(JSON.stringify(entities), fact.id);
  const mention = db.prepare("INSERT OR IGNORE INTO entity_mentions (fact_id, entity_slug) VALUES (?, ?)");
  for (const e of entities) {
    const slug = slugify(e);
    if (slug) mention.run(fact.id, slug);
  }
  return { ...fact, entities };
}

export function forgetFact(
  db: InstanceType<typeof Database>,
  query: string,
  by: "agent" | "background" = "agent",
): OneFactResult {
  const found = findOneFactByContent(db, query);
  if (found.matches === 0) {
    return { ok: false, error: `no fact matched "${query}"`, matches: 0 };
  }
  if (found.matches > 1) {
    return {
      ok: false,
      error: `ambiguous: ${found.matches} facts match "${query}". Use a more specific substring.`,
      matches: found.matches,
      preview: found.preview,
    };
  }
  const oldFact = found.fact!;
  if (!invalidateFact(db, oldFact.id!, { by, reason: "agent forget" })) return { ok: false, error: BACKGROUND_REFUSAL };
  return { ok: true, fact: oldFact, oldFactId: oldFact.id };
}

// Used by context.ts for system-prompt injection. Returns the top N facts
// ranked by hot-score (confidence × recency-decay). We pull a candidate set
// of 3×limit from SQL ordered by last_updated, then rerank in JS — this
// gives high-confidence older facts a real chance to outrank low-confidence
// newer ones, instead of pure recency ordering where new mid-confidence
// chatter pushes durable knowledge off the prompt.
//
// Opinions still come through their own block in context.ts (back-compat);
// this is the new general-facts injector that surfaces world/observation
// content the agent saved via remember().
export function recallRecentFacts(
  db: InstanceType<typeof Database>,
  opts?: { kinds?: FactKind[]; minConfidence?: number; limit?: number; sinceMs?: number; halfLifeDays?: number }
): RetainedFact[] {
  const kinds = opts?.kinds ?? ["observation", "world", "experience"];
  const limit = opts?.limit ?? 30;
  const minConf = opts?.minConfidence ?? 0.5;
  const halfLife = opts?.halfLifeDays ?? DEFAULT_MEMORY_CONFIG.temporalHalfLifeDays;
  const placeholders = kinds.map(() => "?").join(",");
  const params: unknown[] = [...kinds, minConf];
  let sinceClause = "";
  if (opts?.sinceMs) {
    sinceClause = "AND last_updated >= ?";
    params.push(opts.sinceMs);
  }
  // Candidate window for the hot-score rerank. Sized large enough that a
  // high-confidence older fact still enters the pool when hundreds of
  // recent low-confidence facts sit above it in last_updated DESC order —
  // a 3× window was too tight for real DBs (the rerank ran over a slice
  // that had already excluded the items it was designed to find). 10× the
  // limit with a 500-row floor keeps the JS sort trivial while giving the
  // rerank meaningful selection across the realistic working set.
  params.push(Math.max(limit * 10, 500));
  const rows = db
    .prepare(
      `SELECT * FROM facts
       WHERE kind IN (${placeholders})
         AND confidence >= ?
         AND valid_to IS NULL
         ${sinceClause}
       ORDER BY last_updated DESC
       LIMIT ?`
    )
    .all(...params) as Array<Record<string, unknown>>;

  const candidates = rows.map(rowToFact);
  const now = Date.now();
  const ranked = candidates
    .map((f) => ({ f, score: hotScore(f, now, halfLife) }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.f);

  // Dedup-on-recall: at most one fact per (kind, primary-entity). Safety
  // net for facts that snuck past the auto-invalidation in rememberFact —
  // e.g. legacy migrated facts, or facts inserted directly via retain.
  // The first (highest hot-score) survivor wins; older or lower-confidence
  // entries in the same slot are dropped from the prompt injection but
  // remain queryable via recallByEntity / memory_recall.
  //
  // Facts with no @-entity tag (entities[] is empty) bypass dedup — those
  // are general observations about the user, not entity-scoped statements,
  // and collapsing them by kind alone would crush the prompt.
  const seen = new Set<string>();
  const out: RetainedFact[] = [];
  for (const f of ranked) {
    if (f.entities.length === 0) {
      out.push(f);
    } else {
      const key = `${f.kind}|${f.entities[0].toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }
    if (out.length >= limit) break;
  }
  return out;
}

// Bump last_updated on a set of fact IDs. Used to "reinforce" facts that
// proved relevant in the current turn (matched a mentioned entity, returned
// by an agent-initiated recall). Reinforcement is what lets long-tail facts
// stay hot when they keep coming up. We do NOT reinforce facts just for
// appearing in the default top-N injection — that would defeat the point of
// recency decay.
export function reinforceFacts(
  db: InstanceType<typeof Database>,
  ids: number[]
): number {
  const valid = ids.filter((n) => Number.isFinite(n));
  if (valid.length === 0) return 0;
  const now = Date.now();
  const placeholders = valid.map(() => "?").join(",");
  const r = db
    .prepare(`UPDATE facts SET last_updated = ? WHERE id IN (${placeholders}) AND valid_to IS NULL`)
    .run(now, ...valid);
  return r.changes;
}

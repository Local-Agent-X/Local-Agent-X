import type Database from "better-sqlite3";
import type { FactKind, RetainedFact } from "./types.js";
import { parseFactLine, rowToFact, slugify } from "./utils.js";
import { linkFact } from "./fact-links.js";
import { deriveEntitySlugs, loadKnownEntitySlugs } from "./entity-derive.js";

// Ending a fact's validity, and who may: index-facts-invalidate.ts.
import { invalidateFact, resolverMayEnd, savedFromMessage } from "./index-facts-invalidate.js";
import { backedSource, fromUntrustedSource, isUnbacked, isUserReported, unbackedSource, type FactSource } from "./fact-provenance-label.js";
import { sameWords } from "./owner-quote.js";
import { findResolverCandidates } from "./resolver-candidates.js";
import { findRepeatOf } from "./fact-repeats.js";
import { confidenceOfReplacing, copiesToReplace, endCorrected, kindOfReplacing, replaceCopies, type SaidAgain } from "./fact-corrections.js";
export { invalidateFact, validityStats, type InvalidationActor } from "./index-facts-invalidate.js";

import { createLogger } from "../logger.js";
import { assertMemoryPromotionAllowed, hasFoundQuote, keptQuoteOf, newestMessageOf, type MemoryPromotionContext } from "./promotion-gate.js";
import { askOwnerJudge, undone } from "./owner-judged.js";
import { ownerNowSays } from "./owner-proof.js";
const logger = createLogger("memory.index-facts");

/** The source a save is stored with. `declared`: what the call says it is. `corrects`:
 *  it replaces a fact the user told the agent, which stays protected as that one was. */
export function sourceToStore(declared: string, promotion: MemoryPromotionContext | undefined, corrects = false): FactSource {
  if (promotion?.origin === "user_statement") return { sourceFile: declared };
  if (corrects || hasFoundQuote(promotion)) return backedSource(declared);
  return promotion?.origin === "assistant" ? unbackedSource(declared) : { sourceFile: declared };
}

/**
 * The current fact that already has this very text, but for case and spacing, when a
 * save brings the user's words for it: protected already, it stays as it is; saved as
 * theirs with nothing found of them, `gain` gives it the words and the protection in
 * place, once the save is allowed. `content` is the text as it would be stored.
 */
export function sameTextBacked(db: InstanceType<typeof Database>, content: string, source: FactSource, promotion: MemoryPromotionContext | undefined): { fact: RetainedFact; gain?: () => RetainedFact } | undefined {
  if (!hasFoundQuote(promotion) || fromUntrustedSource(source.sourceFile)) return undefined;
  const same = (db.prepare("SELECT * FROM facts WHERE valid_to IS NULL").all() as Array<Record<string, unknown>>)
    .filter((row) => sameWords(row.content as string, content)).map(rowToFact);
  const theirs = same.find(isUserReported);
  if (theirs) return { fact: theirs };
  const bare = same.find((fact) => isUnbacked(fact.sourceFile));
  if (!bare) return undefined;
  return { fact: bare, gain: () => {
    const quote = keptQuoteOf(promotion);
    gainTheirWords(db, bare.id!, { ...source, provenance: promotion!.origin, quote: quote?.text ?? null, heard: quote?.heard ?? false });
    return rowToFact(db.prepare("SELECT * FROM facts WHERE id = ?").get(bare.id) as Record<string, unknown>);
  } };
}

/** Everything a fact gains with the user's words, in one change of its log. */
export function gainTheirWords(db: InstanceType<typeof Database>, id: number, from: FactSource & { provenance: string | null; quote: string | null; heard: boolean }): void {
  db.prepare("UPDATE facts SET source_file = ?, label_source = ?, provenance = ?, user_quote = ?, user_quote_heard = ? WHERE id = ?")
    .run(from.sourceFile, from.labelSource ?? null, from.provenance, from.quote, from.heard ? 1 : null, id);
}

export function retain(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  text: string,
  sourceFile: string,
  sourceLine = 0,
  promotion?: MemoryPromotionContext,
  /** EVENT time of the source material, epoch ms. Omit when unknown — it is
   *  written as NULL and renderers say so, rather than falling back to the
   *  write time and asserting a date that is off by however long memory took
   *  to run (see RetainedFact.occurredAt). */
  occurredAt?: number | null,
  /** The save replaces a fact the user told the agent (sourceToStore). */
  corrects = false,
): RetainedFact[] {
  assertMemoryPromotionAllowed(text, promotion?.target ?? "memory:retain", promotion);
  const facts: RetainedFact[] = [];
  const quote = keptQuoteOf(promotion);
  const stored = sourceToStore(sourceFile, promotion, corrects);
  const lines = text.split("\n");
  const knownSlugs = loadKnownEntitySlugs(db);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("- ")) continue;

    const bullet = line.slice(2).trim();
    const parsed = parseFactLine(bullet);
    if (!parsed) continue;

    if (parsed.content.length < 3) continue;

    // Entities are derived in code, never trusted to model-typed @-tags —
    // under the tag-only contract 91% of facts shipped with zero entity
    // links, leaving name recognition blind. Content order (subject first)
    // is load-bearing: recallRecentFacts dedups on (kind, entities[0]).
    const validEntities = deriveEntitySlugs(parsed.content, parsed.entities, knownSlugs);
    for (const s of validEntities) knownSlugs.add(s);

    const now = Date.now();
    const entitiesJson = JSON.stringify(validEntities);

    try {
      const result = db
        .prepare(
          `INSERT INTO facts (kind, content, entities, confidence, evidence_for, evidence_against,
           source_file, source_line, timestamp, last_updated, provenance, occurred_at, user_quote, user_quote_heard, label_source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          parsed.kind,
          parsed.content,
          entitiesJson,
          parsed.confidence,
          "[]",
          "[]",
          stored.sourceFile,
          sourceLine + i + 1,
          now,
          now,
          promotion?.origin ?? null,
          occurredAt ?? null,
          quote?.text ?? null,
          quote?.heard ? 1 : null,
          stored.labelSource ?? null
        );

      const factId = result.lastInsertRowid as number;

      const fact: RetainedFact = {
        id: factId,
        kind: parsed.kind,
        content: parsed.content,
        entities: validEntities,
        confidence: parsed.confidence,
        evidenceFor: [],
        evidenceAgainst: [],
        sourceFile: stored.sourceFile,
        labelSource: stored.labelSource ?? null,
        sourceLine: sourceLine + i + 1,
        timestamp: now,
        lastUpdated: now,
        occurredAt: occurredAt ?? null,
        provenance: promotion?.origin ?? null,
        userQuote: quote?.text ?? null,
        userQuoteHeard: quote?.heard ?? false,
      };

      const { indexError } = linkFact(db, hasFts, factId, parsed.content, validEntities);
      if (indexError) {
        (fact as RetainedFact & { indexFailed?: boolean; indexError?: string }).indexFailed = true;
        (fact as RetainedFact & { indexFailed?: boolean; indexError?: string }).indexError = indexError;
      }

      facts.push(fact);
    } catch (e) {
      const msg = (e as Error).message;
      if (!msg.includes("UNIQUE")) {
        logger.warn(`[memory] Failed to retain fact: ${msg}`);
      }
    }
  }

  return facts;
}

/** Write the row of a statement retainSmart keeps. */
function insertStatement(db: InstanceType<typeof Database>, fact: RetainedFact): RetainedFact {
  const id = db.prepare(
    `INSERT INTO facts (kind, content, entities, confidence, evidence_for, evidence_against,
       source_file, source_line, timestamp, last_updated, valid_from, provenance, occurred_at, user_quote, user_quote_heard, label_source)
     VALUES (?, ?, ?, ?, '[]', '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(fact.kind, fact.content, JSON.stringify(fact.entities), fact.confidence,
        fact.sourceFile, fact.sourceLine, fact.timestamp, fact.lastUpdated, fact.validFrom, fact.provenance ?? null,
        fact.occurredAt ?? null, fact.userQuote ?? null, fact.userQuoteHeard ? 1 : null, fact.labelSource ?? null).lastInsertRowid as number;
  return { ...fact, id };
}

export async function retainSmart(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  text: string,
  sourceFile: string,
  sourceLine = 0,
  opts?: { candidateLimit?: number; resolverOpts?: { provider?: "ollama" | "anthropic" | "openai" | "auto"; model?: string }; promotion?: MemoryPromotionContext; occurredAt?: number | null; sourceMessageId?: string; userNames?: string[];
    /** When the message the facts are taken from was sent, if known: the pass runs later. */
    saidAt?: number }
): Promise<{ facts: RetainedFact[]; ended: RetainedFact[]; decisions: Array<{ content: string; op: string; targetId?: number; reason: string }> }> {
  assertMemoryPromotionAllowed(text, opts?.promotion?.target ?? "memory:retain", opts?.promotion);
  const { resolveFact } = await import("./resolver.js");
  const candidateLimit = opts?.candidateLimit ?? 5;
  const facts: RetainedFact[] = [];
  const ended: RetainedFact[] = [];
  const decisions: Array<{ content: string; op: string; targetId?: number; reason: string }> = [];
  const quote = keptQuoteOf(opts?.promotion);
  const stored = sourceToStore(sourceFile, opts?.promotion);
  const lines = text.split("\n");
  const knownSlugs = loadKnownEntitySlugs(db);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("- ")) continue;
    const bullet = line.slice(2).trim();
    const parsed = parseFactLine(bullet);
    if (!parsed || parsed.content.length < 3) continue;
    // Same code-derived entity contract as retain() above.
    const validEntities = deriveEntitySlugs(parsed.content, parsed.entities, knownSlugs);
    for (const s of validEntities) knownSlugs.add(s);

    const replacing = {
      provenance: opts?.promotion?.origin ?? null, sourceFile: stored.sourceFile, occurredAt: opts?.occurredAt ?? null, savedAt: Date.now(),
      content: parsed.content, entities: validEntities, userNames: opts?.userNames ?? [],
    };
    // Only a statement whose time is known can be newer than another (fact-corrections.ts).
    const at = opts?.occurredAt ?? opts?.saidAt;
    const same = sameTextBacked(db, parsed.content, stored, opts?.promotion);
    const said = at === undefined ? undefined : same?.fact ?? findRepeatOf(db, hasFts, replacing);
    const ownerSays = (wholeRule?: boolean) => ownerNowSays(opts?.promotion, parsed.content, wholeRule);
    const newest = newestMessageOf(opts?.promotion);
    const repeats = (): SaidAgain => (said && at !== undefined ? copiesToReplace(db, hasFts, { ...replacing, at, sourceMessageId: opts?.sourceMessageId }, said, ownerSays) : { replace: [] });
    await askOwnerJudge(newest, repeats);
    const { replace: copies, judged } = repeats();
    if (same && copies.length === 0) {
      same.gain?.();
      logger.info(`[memory] nothing saved — fact #${same.fact.id} has this text${same.gain ? ", and now the user's words for it" : ""}`);
      decisions.push({ content: parsed.content, op: "NOOP", reason: "a fact has this text" });
      continue;
    }
    if (said && copies.length === 0) {
      decisions.push({ content: parsed.content, op: "NOOP", reason: `fact #${said.id} says this` });
      continue;
    }
    if (opts?.sourceMessageId && savedFromMessage(db, parsed.content, opts.sourceMessageId)) {
      logger.info(`[memory] nothing saved — the agent already saved this from the same message: ${parsed.content.slice(0, 80)}`);
      decisions.push({ content: parsed.content, op: "NOOP", reason: "already saved from the same message" });
      continue;
    }
    const candidates = findResolverCandidates(db, hasFts, parsed.content, validEntities, candidateLimit).filter((c) => !copies.some((copy) => copy.id === c.id));
    const decision = await resolveFact(parsed.content, candidates, opts?.resolverOpts);
    decisions.push({ content: parsed.content, op: decision.op, targetId: decision.targetId, reason: decision.reason });

    if (decision.op === "NOOP" && copies.length === 0) continue;
    // A change the resolver may not make (index-facts-invalidate.ts) ends
    // nothing. The new statement is kept as a fact of its own unless a current
    // fact it may trust as much is a copy of it (fact-repeats.ts): kept unconditionally, a background copy of what
    // the agent had just saved ("User's cousin Odalys keeps her sailboat …
    // slip 14") became a duplicate that update_fact matched twice or half
    // (fd10f5a4); dropped unconditionally, a sailboat fact the resolver
    // misjudged as an update of the cousin fact was lost, with the agent
    // claiming it saved (9115bd39).
    let op = decision.op;
    if ((op === "UPDATE" || op === "DELETE") && decision.targetId !== undefined
      && !resolverMayEnd(db, decision.targetId, replacing)) {
      if (copies.length === 0 && findRepeatOf(db, hasFts, replacing)) {
        logger.info(`[memory] resolver may not end fact #${decision.targetId}; nothing saved — already stored: ${decision.reason}`);
        continue;
      }
      logger.info(`[memory] resolver may not end fact #${decision.targetId}; saved as a new fact: ${decision.reason}`);
      op = "ADD";
    }

    const now = Date.now();
    const insert = () => insertStatement(db, {
      kind: kindOfReplacing(copies, parsed.kind), content: parsed.content, entities: validEntities,
      confidence: copies.length > 0 ? confidenceOfReplacing(copies, parsed.confidence) : parsed.confidence, evidenceFor: [], evidenceAgainst: [],
      sourceFile: stored.sourceFile, labelSource: stored.labelSource ?? null, sourceLine: sourceLine + i + 1, timestamp: now, lastUpdated: now,
      occurredAt: opts?.occurredAt ?? null,
      validFrom: now, validTo: null, provenance: opts?.promotion?.origin ?? null,
      userQuote: quote?.text ?? null, userQuoteHeard: quote?.heard ?? false,
    });
    const save = () => (copies.length > 0 ? replaceCopies(db, copies, { by: "resolver", replacing, judged }, insert) : insert());
    const correct = (saved: RetainedFact) => (at === undefined ? []
      : endCorrected(db, hasFts, saved, { by: "resolver", ownerSays, sourceMessageId: opts?.sourceMessageId, replacing: { ...replacing, savedAt: at } }));
    await askOwnerJudge(newest, () => undone(db, () => { const saved = save(); if (saved) correct(saved); }));
    try {
      const saved = save();
      if (!saved) continue;
      const factId = saved.id!;

      // UPDATE or DELETE, the old one stale or false: either way what the new
      // statement says is the reason, so it is stored and named as such.
      if ((op === "UPDATE" || op === "DELETE") && decision.targetId !== undefined) {
        invalidateFact(db, decision.targetId, { by: "resolver", reason: `superseded by ${factId}: ${op === "DELETE" ? "said to be false: " : ""}${decision.reason}`, replacedBy: factId, replacing });
        logger.info(`[memory] fact #${decision.targetId} replaced by #${factId}: ${decision.reason}`);
      }

      linkFact(db, hasFts, factId, parsed.content, saved.entities);
      facts.push(saved);
      ended.push(...correct(saved));
    } catch (e) {
      const msg = (e as Error).message;
      logger.warn(`[memory] retainSmart failed on "${parsed.content.slice(0, 60)}": ${msg}`);
    }
  }

  return { facts, ended, decisions };
}


export function recallByEntity(
  db: InstanceType<typeof Database>,
  entitySlug: string,
  limit = 20,
  opts?: { includeInvalidated?: boolean }
): RetainedFact[] {
  const slug = slugify(entitySlug);
  const validFilter = opts?.includeInvalidated ? "" : "AND f.valid_to IS NULL";
  const rows = db
    .prepare(
      `SELECT f.* FROM facts f
       JOIN entity_mentions em ON em.fact_id = f.id
       WHERE em.entity_slug = ? ${validFilter}
       ORDER BY f.timestamp DESC
       LIMIT ?`
    )
    .all(slug, limit) as Array<Record<string, unknown>>;

  return rows.map(rowToFact);
}

export function recallByKind(
  db: InstanceType<typeof Database>,
  kind: FactKind,
  limit = 20,
  opts?: { includeInvalidated?: boolean }
): RetainedFact[] {
  const validFilter = opts?.includeInvalidated ? "" : "AND valid_to IS NULL";
  const rows = db
    .prepare(`SELECT * FROM facts WHERE kind = ? ${validFilter} ORDER BY timestamp DESC LIMIT ?`)
    .all(kind, limit) as Array<Record<string, unknown>>;
  return rows.map(rowToFact);
}

// Every currently-valid fact across all kinds, newest first. Unlike
// recallRecentFacts (kind-filtered, confidence-gated, entity-deduped for prompt
// injection), this is the unfiltered candidate pool for importance ranking —
// stable high-confidence facts must not be excluded before they can be scored.
export function allValidFacts(
  db: InstanceType<typeof Database>,
  limit = 1000,
): RetainedFact[] {
  const rows = db
    .prepare(`SELECT * FROM facts WHERE valid_to IS NULL ORDER BY timestamp DESC LIMIT ?`)
    .all(limit) as Array<Record<string, unknown>>;
  return rows.map(rowToFact);
}

export function recallByTime(
  db: InstanceType<typeof Database>,
  since: Date,
  until?: Date,
  limit = 50,
  opts?: { includeInvalidated?: boolean }
): RetainedFact[] {
  const sinceMs = since.getTime();
  const untilMs = until ? until.getTime() : Date.now();
  const validFilter = opts?.includeInvalidated ? "" : "AND valid_to IS NULL";
  const rows = db
    .prepare(
      `SELECT * FROM facts WHERE timestamp >= ? AND timestamp <= ? ${validFilter}
       ORDER BY timestamp DESC LIMIT ?`
    )
    .all(sinceMs, untilMs, limit) as Array<Record<string, unknown>>;
  return rows.map(rowToFact);
}

export function recallOpinions(
  db: InstanceType<typeof Database>,
  entitySlug?: string,
  opts?: { includeInvalidated?: boolean }
): RetainedFact[] {
  const validFilter = opts?.includeInvalidated ? "" : "AND f.valid_to IS NULL";
  if (entitySlug) {
    const slug = slugify(entitySlug);
    const rows = db
      .prepare(
        `SELECT f.* FROM facts f
         JOIN entity_mentions em ON em.fact_id = f.id
         WHERE f.kind = 'opinion' AND em.entity_slug = ? ${validFilter}
         ORDER BY f.confidence DESC, f.last_updated DESC`
      )
      .all(slug) as Array<Record<string, unknown>>;
    return rows.map(rowToFact);
  }

  const bareValidFilter = opts?.includeInvalidated ? "" : "AND valid_to IS NULL";
  const rows = db
    .prepare(
      `SELECT * FROM facts WHERE kind = 'opinion' ${bareValidFilter} ORDER BY confidence DESC, last_updated DESC`
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(rowToFact);
}

export function recallAsOf(
  db: InstanceType<typeof Database>,
  asOf: Date,
  opts?: { kind?: FactKind; entitySlug?: string; limit?: number }
): RetainedFact[] {
  const t = asOf.getTime();
  const limit = opts?.limit ?? 50;
  const conditions: string[] = [
    "(f.valid_from IS NULL OR f.valid_from <= ?)",
    "(f.valid_to IS NULL OR f.valid_to > ?)",
  ];
  const params: unknown[] = [t, t];
  let join = "";
  if (opts?.kind) { conditions.push("f.kind = ?"); params.push(opts.kind); }
  if (opts?.entitySlug) {
    join = "JOIN entity_mentions em ON em.fact_id = f.id";
    conditions.push("em.entity_slug = ?");
    params.push(slugify(opts.entitySlug));
  }
  params.push(limit);

  const rows = db
    .prepare(
      `SELECT f.* FROM facts f ${join}
       WHERE ${conditions.join(" AND ")}
       ORDER BY f.timestamp DESC LIMIT ?`
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(rowToFact);
}

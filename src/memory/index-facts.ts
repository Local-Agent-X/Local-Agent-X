import type Database from "better-sqlite3";
import type { FactKind, RetainedFact } from "./types.js";
import { parseFactLine, rowToFact, slugify } from "./utils.js";
import { linkFact } from "./fact-links.js";
import { deriveEntitySlugs, loadKnownEntitySlugs } from "./entity-derive.js";

// Ending a fact's validity, and who may: index-facts-invalidate.ts.
import { backedSource, fromUntrustedSource, isUnbacked, isUserReported, unbackedSource, type FactSource } from "./fact-provenance-label.js";
import { sameWords } from "./owner-quote.js";
export { invalidateFact, validityStats, type InvalidationActor } from "./index-facts-invalidate.js";

import { createLogger } from "../logger.js";
import { ownerSaidAt } from "./owner-proof.js";
import { assertMemoryPromotionAllowed, hasFoundQuote, keptQuoteOf, messageArrivedAt, type MemoryPromotionContext } from "./promotion-gate.js";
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
export function sameTextBacked(db: InstanceType<typeof Database>, content: string, source: FactSource, promotion: MemoryPromotionContext | undefined): { fact: RetainedFact; gain?: (saidAt?: number) => RetainedFact } | undefined {
  if (!hasFoundQuote(promotion) || fromUntrustedSource(source.sourceFile)) return undefined;
  const same = (db.prepare("SELECT * FROM facts WHERE valid_to IS NULL").all() as Array<Record<string, unknown>>)
    .filter((row) => sameWords(row.content as string, content)).map(rowToFact);
  const theirs = same.find(isUserReported);
  if (theirs) return { fact: theirs };
  const bare = same.find((fact) => isUnbacked(fact.sourceFile));
  if (!bare) return undefined;
  return { fact: bare, gain: (saidAt) => {
    const quote = keptQuoteOf(promotion);
    gainTheirWords(db, bare.id!, { ...source, provenance: promotion!.origin, quote: quote?.text ?? null, heard: quote?.heard ?? false, saidAt });
    return rowToFact(db.prepare("SELECT * FROM facts WHERE id = ?").get(bare.id) as Record<string, unknown>);
  } };
}

/** Everything a fact gains with the user's words, in one change of its log. `saidAt`: when they
 *  said just this. */
export function gainTheirWords(db: InstanceType<typeof Database>, id: number, from: FactSource & { provenance: string | null; quote: string | null; heard: boolean; saidAt?: number }): void {
  db.prepare("UPDATE facts SET source_file = ?, label_source = ?, provenance = ?, user_quote = ?, user_quote_heard = ?, timestamp = MAX(timestamp, ?), order_proven_at = COALESCE(?, order_proven_at) WHERE id = ?")
    .run(from.sourceFile, from.labelSource ?? null, from.provenance, from.quote, from.heard ? 1 : null, from.saidAt ?? 0, from.saidAt ?? null, id);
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
    // What is taken from a message counts from when that arrived, not from this save; what
    // it says word for word is proven said then (index-facts-invalidate.ts ownersWordOn).
    const provenAt = ownerSaidAt(promotion, parsed.content);
    const saidAt = provenAt ?? messageArrivedAt(promotion) ?? now;
    const entitiesJson = JSON.stringify(validEntities);

    try {
      const result = db
        .prepare(
          `INSERT INTO facts (kind, content, entities, confidence, evidence_for, evidence_against,
           source_file, source_line, timestamp, last_updated, provenance, occurred_at, user_quote, user_quote_heard, label_source, order_proven_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
          saidAt,
          now,
          promotion?.origin ?? null,
          occurredAt ?? null,
          quote?.text ?? null,
          quote?.heard ? 1 : null,
          stored.labelSource ?? null,
          provenAt ?? null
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
        timestamp: saidAt,
        lastUpdated: now,
        occurredAt: occurredAt ?? null,
        provenance: promotion?.origin ?? null,
        userQuote: quote?.text ?? null,
        userQuoteHeard: quote?.heard ?? false,
        orderProvenAt: provenAt ?? null,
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

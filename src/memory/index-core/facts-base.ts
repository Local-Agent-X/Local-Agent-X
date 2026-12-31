/**
 * Facts / knowledge-graph surface of MemoryIndex (PRD §6).
 *
 * Pure structural lift out of index-core.ts: the retain/recall/validity,
 * single-fact agent ops, relations, reflect, and top-important ranking move
 * onto this base class. Behavior
 * and method signatures are unchanged — these are the same thin delegations
 * over ./index-facts, ./index-facts-mutate, ./index-relations, ./index-reflect
 * the class held inline. MemoryIndex extends this base and supplies the shared
 * db / hasFts / entitiesDir / dirty state and the reindex hook.
 */
import type Database from "better-sqlite3";
import type { FactKind, RetainedFact } from "../types.js";
import * as Facts from "../index-facts.js";
import * as FactsMutate from "../index-facts-mutate.js";
import * as Relations from "../index-relations.js";
import * as Reflectx from "../index-reflect.js";
import { refreshEntityPagesAfterDelete, updateEntityPage } from "../index-forget.js";
import { listFactEvents, withFactActor, type FactEvent, type FactEventOp } from "../fact-events.js";
import { undoFactEvent, type UndoResult } from "../fact-undo.js";
import { rowToFact, slugify } from "../utils.js";
import { scoreFact, type ImportanceScore } from "../cognitive/importance/index.js";
import { newestMessageOf, unspent, type MemoryPromotionContext } from "../promotion-gate.js";
import { askOwnerJudge, undone } from "../owner-judged.js";
import { retainSmart, tryRetainSmart, type SmartSaveOptions } from "../retain-smart.js";
import { join } from "node:path";
import { userNameIn } from "../profile-text.js";

/** How a tool saves one fact. */
export interface FactSaveOptions { kind?: FactKind; confidence?: number; sourceFile?: string; promotion?: MemoryPromotionContext; sourceMessageId?: string; by?: "agent" | "background" }
/** A save not made yet; `query`: it corrects the fact that names. */
export interface FactSave { query?: string; content: string; opts?: FactSaveOptions }

export abstract class MemoryFactsBase {
  protected abstract db: InstanceType<typeof Database>;
  protected abstract entitiesDir: string;
  protected abstract memoryDir: string;
  protected abstract dirty: boolean;
  protected abstract hasFts: boolean;
  protected abstract reindexThroughUniversal(
    target: "daily-log" | "entity",
    slug?: string,
  ): Promise<void>;

  // ── RETAIN ──

  retain(
    text: string,
    sourceFile: string,
    sourceLine = 0,
    promotion?: MemoryPromotionContext,
    occurredAt?: number | null,
  ): RetainedFact[] {
    return this.refreshEntityPages(Facts.retain(this.db, this.hasFts, text, sourceFile, sourceLine, promotion, occurredAt));
  }

  async retainSmart(
    text: string,
    sourceFile: string,
    sourceLine = 0,
    opts?: { candidateLimit?: number; resolverOpts?: { provider?: "ollama" | "anthropic" | "openai" | "auto"; model?: string }; promotion?: MemoryPromotionContext; occurredAt?: number | null; sourceMessageId?: string; saidAt?: number }
  ): Promise<{ facts: RetainedFact[]; decisions: Array<{ content: string; op: string; targetId?: number; reason: string }> }> {
    const result = await retainSmart(this.db, this.hasFts, text, sourceFile, sourceLine, { ...opts, userNames: this.userNames() });
    this.refreshEntityPages([...result.facts, ...result.ended]);
    return result;
  }

  /** askOwnerFirst for facts taken from one message, each to be saved with retainSmart. */
  async askOwnerOfRetained(saves: ReadonlyArray<{ text: string; sourceFile: string; opts: SmartSaveOptions }>): Promise<void> {
    const userNames = this.userNames();
    await askOwnerJudge(newestMessageOf(saves[0]?.opts.promotion), () => undone(this.db, () => {
      for (const { text, sourceFile, opts } of saves) tryRetainSmart(this.db, this.hasFts, text, sourceFile, { ...opts, userNames });
    }));
  }

  /** The names the user goes by in facts, for the resolver's same-subject rule:
   *  the Name in USER.md, which sits two levels above the entity pages. */
  private userNames(): string[] {
    const name = userNameIn(join(this.entitiesDir, "..", ".."));
    return name ? [name] : [];
  }

  // ── RECALL ──

  recallByEntity(entitySlug: string, limit = 20, opts?: { includeInvalidated?: boolean }): RetainedFact[] {
    return Facts.recallByEntity(this.db, entitySlug, limit, opts);
  }

  recallByKind(kind: FactKind, limit = 20, opts?: { includeInvalidated?: boolean }): RetainedFact[] {
    return Facts.recallByKind(this.db, kind, limit, opts);
  }

  recallByTime(since: Date, until?: Date, limit = 50, opts?: { includeInvalidated?: boolean }): RetainedFact[] {
    return Facts.recallByTime(this.db, since, until, limit, opts);
  }

  recallOpinions(entitySlug?: string, opts?: { includeInvalidated?: boolean }): RetainedFact[] {
    return Facts.recallOpinions(this.db, entitySlug, opts);
  }

  recallAsOf(asOf: Date, opts?: { kind?: FactKind; entitySlug?: string; limit?: number }): RetainedFact[] {
    return Facts.recallAsOf(this.db, asOf, opts);
  }

  // ── Validity ──

  invalidateFact(id: number, opts: Parameters<typeof Facts.invalidateFact>[2]): boolean {
    return Facts.invalidateFact(this.db, id, opts);
  }

  validityStats(): { valid: number; invalidated: number } {
    return Facts.validityStats(this.db);
  }

  // ── Change log (fact-events.ts) ──

  /** Memory changes, newest first; see listFactEvents. */
  memoryChanges(opts?: { limit?: number; ops?: FactEventOp[]; factId?: number; contains?: string; beforeId?: number }): FactEvent[] {
    return listFactEvents(this.db, opts);
  }

  /** Undo change `eventId` as `actor` and rebuild the pages that show it. */
  undoMemoryChange(eventId: number, actor: string): UndoResult {
    const result = undoFactEvent(this.db, this.hasFts, eventId, actor);
    if (result.ok) {
      refreshEntityPagesAfterDelete(this.db, this.entitiesDir, () => { this.dirty = true; },
        (s) => { this.reindexThroughUniversal("entity", s).catch(() => {}); }, result.entities.map(slugify).filter(Boolean));
    }
    return result;
  }

  // ── Single-fact agent API (used by remember / update_fact / forget tools) ──

  /** Before the saves of one call are made, have a model judge what of the user's newest
   *  message they hang on and it does not say word for word (owner-judged.ts). Each is
   *  made and taken back, so only what changes its outcome is asked. */
  async askOwnerFirst(saves: readonly FactSave[]): Promise<void> {
    await askOwnerJudge(newestMessageOf(saves[0]?.opts?.promotion), () => undone(this.db, () => {
      for (const save of saves) unspent(save.opts?.promotion, () => this.writeFact(save));
    }));
  }

  /** The database's part of a save. A fact that was already there keeps the message it came from. */
  private writeFact({ query, content, opts }: FactSave): FactsMutate.OneFactResult {
    const result = withFactActor(this.db, opts?.by ?? "agent", () => (query === undefined
      ? FactsMutate.rememberFact(this.db, this.hasFts, content, opts)
      : FactsMutate.updateFact(this.db, this.hasFts, query, content, opts)), { unlessSet: true });
    if (result.fact && !result.alreadySaved) this.recordSourceMessage(result.fact, opts?.sourceMessageId);
    return result;
  }

  rememberFact(content: string, opts?: FactSaveOptions): FactsMutate.OneFactResult {
    const result = this.writeFact({ content, opts });
    // The page of a fact that was already saved did not change.
    if (result.fact && (!result.alreadySaved || result.gained || result.ended?.length)) this.refreshEntityPages([result.fact, ...(result.ended ?? [])]);
    return result;
  }

  updateFact(query: string, newContent: string, opts?: FactSaveOptions): FactsMutate.OneFactResult {
    const result = this.writeFact({ query, content: newContent, opts });
    if (result.fact) this.refreshEntityPages([result.fact, ...this.factsById([result.oldFactId]), ...(result.ended ?? [])]);
    return result;
  }

  /** The one current fact `query` would select for update_fact / forget. */
  findOneFact(query: string): ReturnType<typeof FactsMutate.findOneFactByContent> {
    return FactsMutate.findOneFactByContent(this.db, query);
  }

  forgetFact(query: string, by: "agent" | "background" = "agent"): FactsMutate.OneFactResult {
    const result = withFactActor(this.db, by, () => FactsMutate.forgetFact(this.db, query, by), { unlessSet: true });
    if (result.fact) this.refreshEntityPages([result.fact]);
    return result;
  }

  /**
   * Rebuild the entity page of every entity these facts name. The page is how
   * a fact reaches memory_search (search indexes text, not the facts table),
   * and it was rebuilt only by reflect or a pattern forget — so a fact saved
   * mid-chat could not be searched for until maintenance ran (qwen3:8b eval
   * 2026-10-13: memory_search "Odalys's sailboat slip" → 0 hits beside a
   * current fact). The write returns as before; pages are file writes and the
   * index picks them up on the next search's sync.
   */
  private refreshEntityPages<T extends RetainedFact[]>(facts: T): T {
    const bySlug = new Map<string, RetainedFact[]>();
    for (const fact of facts) {
      for (const entity of fact.entities) {
        const slug = slugify(entity);
        if (slug) bySlug.set(slug, [...(bySlug.get(slug) ?? []), fact]);
      }
    }
    for (const [slug, recent] of bySlug) {
      updateEntityPage(this.db, this.entitiesDir, () => { this.dirty = true; },
        (s) => { this.reindexThroughUniversal("entity", s).catch(() => {}); }, slug, recent);
    }
    return facts;
  }

  /** The user message an agent save answered (schema v19), on the row and
   *  the returned fact. Absent for writes no user message produced. */
  private recordSourceMessage(fact: RetainedFact, messageId: string | undefined): void {
    if (!messageId || fact.id === undefined) return;
    this.db.prepare("UPDATE facts SET source_message_id = ? WHERE id = ?").run(messageId, fact.id);
    fact.sourceMessageId = messageId;
  }

  private factsById(ids: Array<number | undefined>): RetainedFact[] {
    return ids.flatMap((id) => {
      if (id === undefined) return [];
      const row = this.db.prepare("SELECT * FROM facts WHERE id = ?").get(id) as Record<string, unknown> | undefined;
      return row ? [rowToFact(row)] : [];
    });
  }

  recallRecentFacts(opts?: { kinds?: FactKind[]; minConfidence?: number; limit?: number; sinceMs?: number; halfLifeDays?: number }): RetainedFact[] {
    return FactsMutate.recallRecentFacts(this.db, opts);
  }

  reinforceFacts(ids: number[]): number {
    return FactsMutate.reinforceFacts(this.db, ids);
  }

  // The user's most important memories, highest score first. Scores the full
  // valid-fact pool (capped) and ranks by the importance formula — confidence,
  // emotional salience, richness, reinforcement, recency.
  topImportantFacts(limit = 20): Array<{ fact: RetainedFact; importance: ImportanceScore }> {
    const now = Date.now();
    return Facts.allValidFacts(this.db, 1000)
      .map((fact) => ({ fact, importance: scoreFact(fact, now) }))
      .sort((a, b) => b.importance.score - a.importance.score)
      .slice(0, Math.max(1, limit));
  }

  // ── Relations ──

  storeRelation(opts: {
    subject: string;
    predicate: string;
    object: string;
    factId?: number;
    chunkId?: number;
    confidence?: number;
  }): void {
    Relations.storeRelation(this.db, opts);
  }

  getRelationsFor(entity: string, limit = 30): Array<{ subject: string; predicate: string; object: string; factId: number | null; chunkId: number | null }> {
    return Relations.getRelationsFor(this.db, entity, limit);
  }

  traverseFrom(entity: string, maxHops = 2): Set<string> {
    return Relations.traverseFrom(this.db, entity, maxHops);
  }

  extractRelations(text: string, entities: string[], factId?: number, chunkId?: number): number {
    return Relations.extractRelations(this.db, text, entities, factId, chunkId);
  }

  relationCount(): number {
    return Relations.relationCount(this.db);
  }

  // ── Supersede sweep ──

  /** End up to `budget` stored facts that an older current fact already says
   *  (supersede-sweep.ts sweepRepeatedFacts), and rebuild the pages of both. */
  async sweepRepeatedFacts(budget: number): Promise<{ examined: number; ended: number; backlogLeft: boolean }> {
    const { sweepRepeatedFacts } = await import("../supersede-sweep.js");
    const r = await sweepRepeatedFacts(this.db, this.hasFts, budget);
    this.refreshEntityPages([...r.ended, ...r.kept]);
    return { examined: r.examined, ended: r.ended.length, backlogLeft: r.backlogLeft };
  }

  /** Let up to `budget` stored facts end the older facts they make stale
   *  (supersede-sweep.ts), and rebuild the pages of both. */
  async sweepSupersededFacts(budget: number): Promise<{ examined: number; replaced: number; backlogLeft: boolean }> {
    const { resolveFact } = await import("../resolver.js");
    const { sweepSupersededFacts } = await import("../supersede-sweep.js");
    const r = await sweepSupersededFacts(this.db, this.hasFts, (content, candidates) => resolveFact(content, candidates), budget, this.userNames());
    this.refreshEntityPages([...r.ended, ...r.replacing]);
    return { examined: r.examined, replaced: r.ended.length, backlogLeft: r.backlogLeft };
  }

  /** Take model-written rules for how to treat the user out of live facts and
   *  memory files (conduct-rule-sweep.ts), and rebuild the pages of the facts
   *  it changed. */
  async sweepConductRules(): Promise<{ facts: number; files: number }> {
    const { sweepConductRuleFacts, sweepConductRuleFiles, userAskedFor } = await import("../conduct-rule-sweep.js");
    const r = sweepConductRuleFacts(this.db, this.hasFts);
    this.refreshEntityPages(r.ended.flatMap((e) => (e.replacement ? [e.fact, e.replacement] : [e.fact])));
    const files = sweepConductRuleFiles(this.memoryDir, (rule) => userAskedFor(this.db, this.hasFts, rule), { db: this.db, hasFts: this.hasFts });
    if (files.length > 0) this.dirty = true;
    return { facts: r.ended.length, files: files.length };
  }

  // ── Reflect ──

  async reflect(sinceDays = 7): Promise<{
    entitiesUpdated: string[];
    opinionsUpdated: number;
  }> {
    // A week of facts can name hundreds of entities. Their pages are re-indexed
    // one at a time after the rebuild, not as hundreds of concurrent embedding
    // requests; reflect still returns without waiting for them.
    const result = await Reflectx.reflect(
      this.db, this.entitiesDir,
      () => { this.dirty = true; },
      () => {},
      sinceDays,
    );
    void (async () => {
      for (const slug of result.entitiesUpdated) await this.reindexThroughUniversal("entity", slug);
    })();
    return result;
  }
}

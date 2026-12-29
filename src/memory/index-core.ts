import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type {
  Chunk, EmbeddingProvider, MemoryConfig, MemorySearchResult,
} from "./types.js";
import { DEFAULT_MEMORY_CONFIG } from "./types.js";
import { runMemoryGate, type MemoryWriteSource } from "./write-safely.js";
import type { MemoryPromotionContext } from "./promotion-gate.js";
import { openDatabaseSafe } from "./index-db.js";
import * as Schema from "./index-schema.js";
import * as Files from "./index-files.js";
import * as Embedding from "./index-embedding.js";
import * as BlobMigration from "./index-embedding-blob-migration.js";
import * as Sync from "./index-sync.js";
import * as Ingest from "./index-ingest.js";
import { indexMemoryFile, type FileSource, type IndexFileOptions } from "./index-memory-file.js";
import type { IndexResult } from "./universal-index-backfill.js";
import * as Forget from "./index-forget.js";
import * as Search from "./index-search.js";
import type { SearchOptions } from "./index-search.js";
import type { ChunkLimits } from "./chunk-documents.js";
import { startWatcher, type WatcherHandle } from "./index-watcher.js";
import { getStats, topEntities } from "./index-stats.js";
import * as Atlas from "./index-atlas.js";
import * as ImportRecall from "./import-recall.js";
import { getLayout } from "./atlas-layout.js";
import { MemoryFactsBase } from "./index-core/facts-base.js";
import { BackgroundReembed } from "./index-core-reembed.js";
import { withholdsFromThisWork } from "./embedding-reach.js";
import { restoreFacts, snapshotFacts, type FactsRestoreResult, type SnapshotResult } from "./db-backup.js";

import { createLogger } from "../logger.js";
const logger = createLogger("memory.index-core");

/** Longest a search waits on an index pass before answering from the index as
 *  it stands (syncForSearch). Long enough for a just-remembered fact's entity
 *  page; short beside the memory_search tool's 30 s limit. */
export const SEARCH_SYNC_WAIT_MS = 1_500;

export class MemoryIndex extends MemoryFactsBase {
  protected db: InstanceType<typeof Database>;
  private dataDir: string;
  protected memoryDir: string;
  private bankDir: string;
  protected entitiesDir: string;
  private config: MemoryConfig;
  private embeddingProvider: EmbeddingProvider | null = null;
  private reembed = new BackgroundReembed({
    db: () => this.db,
    provider: () => this.embeddingProvider,
    config: () => this.config,
    hasVec: () => this.hasVec,
  });
  protected dirty = true;
  /** Set when the database could not be opened this start: where the broken
   *  file went, and what was restored from a snapshot (null: nothing could
   *  be). The server tells the user. */
  recovery: { movedTo: string; restored: FactsRestoreResult | null } | null = null;
  protected hasFts = false;
  private hasVec = false;
  private watcherHandle: WatcherHandle = { watcher: null, debounceTimer: null };
  /** The index pass in flight, which every caller shares (sync()). */
  private syncRun: Promise<void> | null = null;
  private sessionDeltas = new Map<
    string,
    { lastSize: number; lastMessageCount: number; lastSenderRecords?: number }
  >();

  constructor(dataDir: string, config?: Partial<MemoryConfig>) {
    super();
    this.dataDir = dataDir;
    this.config = { ...DEFAULT_MEMORY_CONFIG, ...config };
    this.memoryDir = join(dataDir, "memory");
    this.bankDir = join(dataDir, "memory", "bank");
    this.entitiesDir = join(dataDir, "memory", "bank", "entities");

    for (const dir of [this.memoryDir, this.bankDir, this.entitiesDir]) {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }

    const dbPath = join(dataDir, "memory.db");
    let movedTo: string | null = null;
    this.db = openDatabaseSafe(dbPath, (to) => { movedTo = to; });
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    // Boot-time WAL truncation: nothing else checkpoints memory.db, so a WAL
    // left by the previous run grows unbounded (observed 485MB) and is
    // replayed on every open. No other readers exist yet, so TRUNCATE works.
    const boot = this.checkpoint();
    if (boot.busy > 0 || boot.log > 0) {
      logger.info(`[memory] Boot WAL checkpoint: busy=${boot.busy} log=${boot.log} checkpointed=${boot.checkpointed}`);
    }

    this.hasFts = Schema.initSchema(this.db).hasFts;
    if (movedTo !== null) this.recovery = { movedTo, restored: restoreFacts(this.db, this.hasFts) };

    startWatcher(this.memoryDir, () => { this.dirty = true; }, this.watcherHandle);

    import("./universal-index.js")
      .then(({ attachUniversalIndex }) => attachUniversalIndex(this))
      .catch(() => { /* universal-index not available — write-through becomes a no-op */ })
      // After the attach, so the rebuilt pages can be re-indexed for search —
      // one page at a time, not hundreds of embedding requests at once.
      .then(async () => {
        if (Forget.rebuildEntityPagesOnce(this.db, this.entitiesDir, () => { this.dirty = true; }, () => {}) === 0) return;
        const { getUniversalIndex } = await import("./universal-index.js");
        await getUniversalIndex()?.reindexStore("entity");
      })
      .catch((e) => logger.warn(`[memory] entity page rebuild failed: ${(e as Error).message}`));
  }

  // ── FTS rebuild ──

  rebuildFtsIndex(): void {
    Schema.rebuildFtsIndex(this.db, this.hasFts);
  }

  // ── Knowledge Memory Files ──

  getDailyLogPath(date?: Date): string {
    return Files.getDailyLogPath(this.memoryDir, date);
  }

  /**
   * Append a line to today's daily log. The optional sessionId is recorded
   * inline so today_context injection can filter by current session at read
   * time — preventing cross-session bleed where one chat sees another
   * chat's transcript via the date-keyed log. Pass undefined for system /
   * background entries that aren't tied to a chat.
   *
   * Format: `[sessionId] [HH:MM:SS] text` (sessionId omitted if undefined).
   */
  appendDailyLog(
    text: string,
    sessionId?: string,
    source: MemoryWriteSource = "tool",
    promotion?: MemoryPromotionContext,
  ): void {
    const logPath = this.getDailyLogPath();
    // Locale-independent HH:MM:SS. toLocaleTimeString() on ja/zh/ko locales
    // yields e.g. "午後3:42:05" — the leading non-digit broke the reader's
    // `[sid] [HH:MM:SS]` tag regex (context.ts filterDailyLogToSession), so
    // tagged lines passed as "untagged" and the cross-session bleed returned.
    const now = new Date();
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const timestamp = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
    const sidTag = sessionId ? `[${sessionId}] ` : "";
    // Defensive idempotent gate — blocks direct callers that bypassed
    // appendToDailyLogSafely. Gate the untrusted payload only: the gate's
    // sanitize step trims edges, so gating the assembled line ate the `\n`
    // separators — entries concatenated onto one line and the line-anchored
    // session filter (context.ts) could never match past the first entry.
    const gated = runMemoryGate({ content: text, source, target: logPath, promotion });
    appendFileSync(logPath, `\n${sidTag}[${timestamp}] ${gated}\n`, "utf-8");
    this.dirty = true;
    this.reindexThroughUniversal("daily-log").catch(() => {});
  }

  protected async reindexThroughUniversal(
    target: "daily-log" | "entity",
    slug?: string,
  ): Promise<void> {
    try {
      const { getUniversalIndex } = await import("./universal-index.js");
      const ui = getUniversalIndex();
      if (!ui) return;
      if (target === "daily-log") await ui.indexDailyLog();
      else if (target === "entity" && slug) await ui.indexEntityPage(slug);
    } catch (e) {
      // The file is on disk and the index is dirty, so the next pass retries it.
      logger.warn(`[memory] ${slug ?? target} not indexed as it was saved, left to the next pass: ${(e as Error).message}`);
    }
  }

  // ── Embedding Provider ──

  // Async: the heavy sqlite passes (signature wipe + dimension self-heal)
  // live in Embedding.attachEmbeddingProvider and yield the event loop, so
  // boot-time callers no longer starve concurrent awaited phases (measured
  // 17-21s setupVoiceWs inflation).
  async setEmbeddingProvider(provider: EmbeddingProvider): Promise<void> {
    // beginSwap makes this call reentrant: it detaches the old provider's
    // recovery listener, stops an in-flight re-embed at its batch boundary,
    // and hands back a staleness probe. A call superseded while it awaited
    // must go inert — its tail used to re-subscribe the OLD provider over
    // the winner's and double-fire the attach kick. The probe is threaded
    // INTO the attach too, so a superseded interior (signature wipe, dim-heal)
    // halts at its next batch boundary instead of wiping the winner's regime.
    const swap = this.reembed.beginSwap();
    this.embeddingProvider = provider;
    const { verdict, hasVec } = await Embedding.attachEmbeddingProvider(this.db, provider, () => !swap.stale());
    if (swap.stale()) return;
    this.reembed.mayRetry = verdict !== "degraded";
    if (hasVec) this.hasVec = true;
    // Drain legacy JSON-text vectors to float32 blobs, THEN backfill anything
    // missing a vector — a provider switch just wiped them, an earlier embed
    // crashed partway, or the drain NULLed a row it couldn't read. Conversion
    // gates the re-embed so those NULLs are picked up in the same pass rather
    // than waiting for the next boot.
    BlobMigration.kickBackgroundBlobConversion(this.db, () => {
      if (swap.stale()) return;
      if (verdict !== "degraded") this.reembed.kick(verdict);
    });
    // Subscribed after the signature reconcile above so a recovery cannot
    // race the wipe; anything it would have caught is covered by the kick
    // that just ran. The degraded verdict does not gate this path — recovery
    // is precisely when a pass can succeed — the kick's own guards do.
    this.reembed.watchProvider(provider);
  }

  // ── Sync ──

  /** Bring the index up to date with the memory files and transcripts. One
   *  pass at a time: a caller arriving mid-pass joins it rather than starting
   *  a second one over the same files. A change made during a pass leaves the
   *  index dirty for the next one; the pass never marks it clean. */
  sync(): Promise<void> {
    if (this.syncRun) return this.syncRun;
    if (!this.dirty) return Promise.resolve();
    this.dirty = false;
    const dirtyRef = { value: true };
    this.syncRun = Sync.syncIndex({
      db: this.db,
      indexFile: (path, source) => this.indexFile(path, source),
      embedderWithheld: () => withholdsFromThisWork(this.embeddingProvider),
      config: this.config,
      hasFts: this.hasFts,
      hasVec: this.hasVec,
      memoryDir: this.memoryDir,
      dataDir: this.dataDir,
      sessionDeltas: this.sessionDeltas,
      dirtyRef,
      syncInProgressRef: { value: false },
    }).then(() => {
      // syncIndex sets it back only when the pass failed.
      if (dirtyRef.value) this.dirty = true;
    }).finally(() => { this.syncRun = null; });
    return this.syncRun;
  }

  /** What a search waits for: the pass, but no longer than SEARCH_SYNC_WAIT_MS.
   *  Re-embedding a grown transcript can take minutes, and it used to run
   *  inside whichever search came first: the nightly dream's searches timed
   *  out at 30 s (17 times, 2026-09..11) and one chat turn in ten waited over
   *  2 s for its memory lookup. The pass keeps going after the search answers
   *  from the index as it stands. */
  private syncForSearch(): Promise<void> {
    const run = this.sync();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, SEARCH_SYNC_WAIT_MS); });
    return Promise.race([run, waited]).finally(() => clearTimeout(timer));
  }

  // ── Public ingest ──

  /** Bring one file of the memory folder, or one transcript, up to date. */
  async indexFile(path: string, source: FileSource, options?: IndexFileOptions): Promise<IndexResult> {
    return indexMemoryFile(
      (chunks, at, from, write) => this.indexChunksIdempotent(chunks, at, from, write),
      this.getChunkConfig(), path, source, options,
    );
  }

  /** Index a conversation's chunks at a virtual path, for a caller that has no
   *  use for the counts. */
  async indexChunks(chunks: Chunk[], virtualPath: string, source: string): Promise<void> {
    await this.indexChunksIdempotent(chunks, virtualPath, source);
  }

  async indexChunksIdempotent(
    chunks: Chunk[],
    virtualPath: string,
    source: string,
    options?: Ingest.IndexWriteOptions,
  ): Promise<IndexResult> {
    return Ingest.indexChunksIdempotent(
      this.db, this.embeddingProvider, this.config, this.hasFts, this.hasVec,
      chunks, virtualPath, source, { onUnembedded: () => this.reembed.retryLater(), ...options },
    );
  }

  // Remove all chunks for a virtual path. Public op lost in the god-file
  // split — callers (benchmark cleanup, re-ingest) relied on it via `as any`,
  // which silently no-op'd once it dropped off the class.
  removeFile(virtualPath: string): void {
    Sync.removeFile(this.db, this.hasFts, this.hasVec, virtualPath);
  }

  // ── Public read-only accessors used by universal-index ──

  getMemoryDir(): string { return this.memoryDir; }
  getDataDir(): string { return this.dataDir; }
  getConfig(): Readonly<MemoryConfig> { return this.config; }
  getChunkConfig(): ChunkLimits {
    return {
      maxChunkChars: this.config.chunkTokens * this.config.charsPerToken,
      overlapChars: this.config.chunkOverlap * this.config.charsPerToken,
    };
  }

  isConversationIngested(conversationId: string, messageCount?: number): boolean {
    return Ingest.isConversationIngested(this.db, conversationId, messageCount);
  }

  markConversationIngested(conversationId: string, title: string, createTime: number, messageCount: number, sourceFormat: string): void {
    Ingest.markConversationIngested(this.db, conversationId, title, createTime, messageCount, sourceFormat);
  }

  getIngestStats(): { total: number; byFormat: Record<string, number> } {
    return Ingest.getIngestStats(this.db);
  }

  getIngestSummary(): Ingest.IngestSourceSummary[] {
    return Ingest.getIngestSummary(this.db);
  }

  listImportConversationsBySource(source: string): string[] {
    return Ingest.listConversationIdsBySource(this.db, source);
  }

  listImportConversationsSince(sinceMs: number): Array<{ conversation_id: string; source_format: string; ingested_at: number; title: string | null }> {
    return Ingest.listConversationIdsSince(this.db, sinceMs);
  }

  // ── Forget ──

  forgetFacts(pattern: string): number {
    return Forget.forgetFacts(
      this.db, this.hasFts, this.entitiesDir,
      () => { this.dirty = true; },
      (slug) => { this.reindexThroughUniversal("entity", slug).catch(() => {}); },
      pattern,
    );
  }

  findFacts(pattern: string): Array<{ id: number; content: string; entities: string[] }> {
    return Forget.findFacts(this.db, pattern);
  }

  findFactsQuoting(pattern: string) { return Forget.findFactsQuoting(this.db, pattern); }

  forgetChunks(pathPattern: string): number {
    return Forget.forgetChunks(this.db, this.hasFts, this.hasVec, pathPattern);
  }

  forgetChunksAtPath(path: string): number { return Forget.forgetChunksAtPath(this.db, this.hasFts, this.hasVec, path); }

  forgetConversation(conversationId: string): number {
    return Forget.forgetConversation(this.db, this.hasFts, this.hasVec, conversationId);
  }

  countConversationChunks(conversationId: string): number { return Forget.countConversationChunks(this.db, conversationId); }

  countChunks(pathPattern: string): number {
    return Forget.countChunks(this.db, pathPattern);
  }

  atlasRecords(limit: number) {
    return Atlas.getAtlasRecords(this.db, limit);
  }

  atlasLayout() {
    return getLayout(this.dataDir, Atlas.getAtlasSignature(this.db));
  }

  atlasChunk(id: number) {
    return Atlas.getChunk(this.db, id);
  }

  // Imported conversation history lives only in chunks (metadata.source_type
  // ='import'): date-scoped recall for memory_recall's date branch, and the
  // whole conversation by its import/… path for memory_get — see import-recall.ts.
  recallImportsByDate(since: Date, until?: Date) { return ImportRecall.recallImportsByDate(this.db, since, until); }

  listNearbyImportDates(target: Date, windowDays = 12): string[] { return ImportRecall.listNearbyImportDates(this.db, target, windowDays); }

  readImportConversation(path: string): string | null { return ImportRecall.readImportConversation(this.db, path); }

  // ── Search ──

  async search(query: string, options?: SearchOptions): Promise<MemorySearchResult[]> {
    return Search.searchInIndex(
      {
        db: this.db,
        embeddingProvider: this.embeddingProvider,
        config: this.config,
        hasFts: this.hasFts,
        sync: () => this.syncForSearch(),
      },
      query,
      options,
    );
  }

  // ── Facts / recall / relations / reflect: see MemoryFactsBase ──

  // ── Stats / lifecycle ──

  getStats(): {
    totalChunks: number;
    totalFiles: number;
    totalFacts: number;
    totalEntities: number;
    hasFts: boolean;
    hasVec: boolean;
    cacheSize: number;
  } {
    return getStats(this.db, this.hasFts, this.hasVec);
  }

  topEntities(limit = 8): Array<{ slug: string; mentions: number }> {
    return topEntities(this.db, limit);
  }

  /** Today's snapshot of the facts nothing can rebuild (db-backup.ts). */
  snapshotFacts(): SnapshotResult {
    return snapshotFacts(this.db);
  }

  markDirty(): void {
    this.dirty = true;
  }

  // Truncate the WAL back to zero. Safe on idle (hygiene jobs): a concurrent
  // readonly snapshot connection (atlas-layout, load-facts, sql-tools) can
  // block truncation — that surfaces as busy > 0, a normal outcome, never an
  // exception.
  checkpoint(): { busy: number; log: number; checkpointed: number } {
    try {
      const rows = this.db.pragma("wal_checkpoint(TRUNCATE)") as
        Array<{ busy: number; log: number; checkpointed: number }>;
      return rows[0] ?? { busy: 0, log: 0, checkpointed: 0 };
    } catch (e) {
      logger.warn(`[memory] WAL checkpoint failed: ${(e as Error).message}`);
      return { busy: 1, log: -1, checkpointed: -1 };
    }
  }

  /** Shared db handle for the memory-hygiene job (cache prune / pragmas). Not for general queries. */
  maintenanceDb(): InstanceType<typeof Database> { return this.db; }

  /** Whether the underlying sqlite handle is open (false after close()). */
  isOpen(): boolean { return this.db.open; }

  close(): void {
    this.reembed.dispose();
    try {
      if (this.watcherHandle.debounceTimer) {
        clearTimeout(this.watcherHandle.debounceTimer);
        this.watcherHandle.debounceTimer = null;
      }
      if (this.watcherHandle.watcher) {
        this.watcherHandle.watcher.close();
        this.watcherHandle.watcher = null;
      }
    } catch {
    } finally {
      try {
        this.db.close();
      } catch {
      }
    }
  }
}

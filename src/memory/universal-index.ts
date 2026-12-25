/**
 * Universal Memory Indexing
 *
 * Write-through indexer + backfill orchestrator for every text store the
 * memory system touches. Replaces the lazy "wait for sync()" path so that
 * every entity page, daily log, session summary and raw session transcript
 * becomes searchable the moment it lands on disk.
 *
 * Reading, cutting and writing a file is MemoryIndex.indexFile, which the sync
 * pass calls too; this module says which files there are and when to index them.
 * Idempotent via content_hash dedup (see MemoryIndex.indexChunksIdempotent).
 * Repeated backfill passes only embed genuinely new chunks.
 *
 * MIND.md is retired — the indexer no longer scans for it. Durable facts
 * live in the indexed Facts DB (src/memory/index-facts.ts), which has its
 * own search path. Legacy chunks with source='mind' may still exist from
 * pre-migration; the 'mind' value remains in the CanonicalSource union so
 * those rows stay readable, but no new chunks are written.
 *
 * These indexers are driven both from write-through paths and from the
 * corpus-wide backfill walk (universal-index-backfill.ts). One file is read in
 * one step (index-memory-file.ts says why); the walk yields between files, which
 * is what keeps it from blocking the server's event loop.
 */

import { existsSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";
import type { MemoryIndex } from "../memory/index.js";
import type { CanonicalSource } from "./types.js";
import type { IndexFileOptions } from "./index-memory-file.js";
import { rootMemoryFileSource } from "./index-files.js";
import { isExcludedFromTranscriptSearch } from "./synthetic-sessions.js";
import { runBackfill, type BackfillReport, type IndexResult } from "./universal-index-backfill.js";

function slugifyEntity(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// Both shapes now live with the walk that produces them; re-exported here so
// existing importers of this module keep working.
export type { IndexResult, BackfillReport } from "./universal-index-backfill.js";

// ── UniversalIndex ───────────────────────────────────────────────────────

export class UniversalIndex {
  private memoryDir: string;
  private sessionsDir: string;
  private summariesDir: string;
  private entitiesDir: string;

  constructor(private memory: MemoryIndex) {
    this.memoryDir = memory.getMemoryDir();
    this.sessionsDir = join(memory.getDataDir(), "sessions");
    this.summariesDir = join(this.memoryDir, "session-summaries");
    this.entitiesDir = join(this.memoryDir, "bank", "entities");
  }

  // Public read accessor for the bound MemoryIndex. Used by orchestrator
  // modules that need to query facts (e.g. contradiction-detector) without
  // having to thread memory through OrchestratorInput.
  getMemory(): MemoryIndex {
    return this.memory;
  }

  // ── Per-store indexers ─────────────────────────────────────────────────

  async indexEntityPage(slug: string, opts?: IndexFileOptions): Promise<IndexResult> {
    return this.memory.indexFile(join(this.entitiesDir, `${slug}.md`), "entity", opts);
  }

  async indexDailyLog(date?: Date, opts?: IndexFileOptions): Promise<IndexResult> {
    const dateStr = (date || new Date()).toISOString().split("T")[0];
    return this.memory.indexFile(join(this.memoryDir, `${dateStr}.md`), "daily-log", opts);
  }

  async indexSessionSummary(sessionId: string, opts?: IndexFileOptions): Promise<IndexResult> {
    return this.memory.indexFile(join(this.summariesDir, `${sessionId}.md`), "session-summary", opts);
  }

  async indexSessionTranscript(sessionId: string, opts?: IndexFileOptions): Promise<IndexResult> {
    if (isExcludedFromTranscriptSearch(sessionId)) return { added: 0, removed: 0, unchanged: 0 };
    return this.memory.indexFile(join(this.sessionsDir, `${sessionId}.jsonl`), "session", opts);
  }

  async indexPersonalityFile(filename: string, opts?: IndexFileOptions): Promise<IndexResult> {
    return this.memory.indexFile(join(this.memoryDir, filename), rootMemoryFileSource(filename), opts);
  }

  // ── Backfill ───────────────────────────────────────────────────────────

  // The corpus-wide walk itself lives in universal-index-backfill.ts, which
  // paces it so it can never monopolise the event loop; this method owns only
  // what needs the db handle. See that module's header for why the walk is
  // paced in-process rather than moved to a worker.
  async backfillAll(opts?: { force?: boolean }): Promise<BackfillReport> {
    return runBackfill(
      {
        entities: this.entitiesDir,
        memory: this.memoryDir,
        summaries: this.summariesDir,
        sessions: this.sessionsDir,
      },
      this,
      {
        force: opts?.force,
      },
    );
  }

  async reindexStore(source: CanonicalSource, opts?: { force?: boolean }): Promise<number> {
    let added = 0;
    switch (source) {
      case "entity": {
        if (!existsSync(this.entitiesDir)) return 0;
        for (const f of readdirSync(this.entitiesDir).filter(f => f.endsWith(".md"))) {
          const r = await this.indexEntityPage(basename(f, ".md"), opts);
          added += r.added;
        }
        return added;
      }
      case "daily-log": {
        if (!existsSync(this.memoryDir)) return 0;
        for (const f of readdirSync(this.memoryDir).filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))) {
          const r = await this.indexDailyLog(new Date(f.replace(".md", "")), opts);
          added += r.added;
        }
        return added;
      }
      case "project-doc":
        // Not a store of this indexer: project documents are walked per
        // project by project-docs/, which owns their add and removal.
        return 0;
      case "inbox":
        // Not a store of this indexer: each inbox item is indexed as it is
        // posted (inbox-recall.ts), and the inbox owns its list.
        return 0;
      case "mind":
        // Retired — kept in the switch only to satisfy the exhaustive type
        // check on CanonicalSource. No new chunks are written.
        return 0;
      case "session-summary": {
        if (!existsSync(this.summariesDir)) return 0;
        for (const f of readdirSync(this.summariesDir).filter(f => f.endsWith(".md"))) {
          const r = await this.indexSessionSummary(basename(f, ".md"), opts);
          added += r.added;
        }
        return added;
      }
      case "session": {
        if (!existsSync(this.sessionsDir)) return 0;
        for (const f of readdirSync(this.sessionsDir).filter(f => f.endsWith(".jsonl") && !f.startsWith("."))) {
          const r = await this.indexSessionTranscript(basename(f, ".jsonl"), opts);
          added += r.added;
        }
        return added;
      }
      case "personality": {
        if (!existsSync(this.memoryDir)) return 0;
        for (const f of readdirSync(this.memoryDir).filter(f => f.endsWith(".md") && !/^\d{4}-\d{2}-\d{2}\.md$/.test(f))) {
          const r = await this.indexPersonalityFile(f, opts);
          added += r.added;
        }
        return added;
      }
      case "import":
        // Imports are one-shot per conversation ID (gated by isConversationIngested).
        // Re-indexing them would mean re-running the import flow, which is out of
        // scope for this module — see conversation-ingest.ts.
        return 0;
    }
  }
}

// ── Singleton accessor ───────────────────────────────────────────────────
//
// MemoryIndex calls back into this module from its write paths. To keep
// the dependency one-way, we expose a singleton bound to the active
// MemoryIndex instance. attach() is called during MemoryIndex construction;
// getInstance() is what write paths use.

let _instance: UniversalIndex | null = null;

export function attachUniversalIndex(memory: MemoryIndex): UniversalIndex {
  // Never rebind over a LIVE index: transient copies (the context-pack
  // fallback opens one for a single search, then closes it) construct inside
  // the same process, and stealing the binding from the server's open index
  // turned universal write-through into a silent no-op once they closed.
  // A closed binding is dead weight and is replaced, so the standalone case
  // (no live index in the process) still binds normally.
  const bound = _instance?.getMemory();
  if (bound && bound !== memory && bound.isOpen()) return _instance!;
  _instance = new UniversalIndex(memory);
  return _instance;
}

export function getUniversalIndex(): UniversalIndex | null {
  return _instance;
}

// Test helper — used by universal-index.test.ts to bind a freshly-constructed
// MemoryIndex without polluting the module-level singleton between cases.
export function _createUniversalIndexForTest(memory: MemoryIndex): UniversalIndex {
  return new UniversalIndex(memory);
}

// Re-export for test inspection
export { slugifyEntity as _slugifyEntity };

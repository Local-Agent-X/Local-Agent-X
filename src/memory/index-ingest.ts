import { statSync } from "node:fs";
import type Database from "better-sqlite3";
import type { Chunk, EmbeddingProvider, MemoryConfig } from "./types.js";
import { embedChunksWithRetry } from "./index-embedding.js";
import { encodeEmbedding } from "./embedding-codec.js";
import { withChunkProvenance } from "./search-helpers.js";
import { embeddableChunks } from "./embedding-reach.js";
import { chunkClocks, type PriorChunk } from "./chunk-clock.js";
import { dropOldCopies } from "./index-old-copies.js";

import { createLogger } from "../logger.js";
const logger = createLogger("memory.index-ingest");

/** What a file on disk looked like when it was read, as listMemoryFiles stamps
 *  it: a sync pass skips a file whose stored stamp still matches. */
export interface FileStamp {
  hash: string;
  mtime: number;
  size: number;
}

export interface IndexWriteOptions {
  /** The file's stamp from before it was read. Without one the path is looked
   *  up now, and a path with no file behind it (import/…, inbox/…) gets a stamp
   *  of its own. */
  stamp?: FileStamp;
  /** Rewrite every chunk, not only those whose text changed. */
  force?: boolean;
  /** Told when chunks are stored without the vector the provider owed them. */
  onUnembedded?: () => void;
}

export function fileStamp(path: string): FileStamp | null {
  try {
    const st = statSync(path);
    return { hash: `${st.mtimeMs}:${st.size}`, mtime: st.mtimeMs, size: st.size };
  } catch {
    return null; // no file behind this path
  }
}

/** Give each chunk its vector where the provider may have it
 *  (embedding-reach.ts: a project document and a private chat's transcript go to
 *  no embedder off this machine); returns how many it owed and did not give.
 *  Every chunk row is written here, so no path to the index, a re-cut included,
 *  goes round that. Never throws: a chunk without one is still found by keyword
 *  and is embedded later by the background pass (index-core-reembed.ts), so the
 *  gap is logged, not fatal. */
async function embedForIndex(
  db: InstanceType<typeof Database>, provider: EmbeddingProvider | null, config: MemoryConfig, chunks: Chunk[], path: string, source: string,
): Promise<number> {
  const toEmbed = provider ? embeddableChunks(provider, source, chunks) : [];
  if (toEmbed.length === 0) return 0;
  try {
    await embedChunksWithRetry(db, provider, config, toEmbed);
  } catch (e) {
    logger.error(`[memory] Embedding step threw for ${path}:`, (e as Error).message);
  }
  // embedChunksWithRetry resolves even when the provider is down (it exhausts
  // its retries and returns no vectors), so count what actually came back.
  const unembedded = toEmbed.reduce((n, c) => n + (c.embedding ? 0 : 1), 0);
  if (unembedded > 0) {
    logger.warn(
      `[memory] ${unembedded}/${toEmbed.length} chunk(s) for ${path} indexed WITHOUT embeddings ` +
      `(vector-invisible until background re-embed) — embedding provider likely unavailable`
    );
  }
  return unembedded;
}

/**
 * The one writer of chunk rows. Makes the rows of `virtualPath` exactly
 * `chunks`, touching only what changed: a chunk whose text is already stored
 * keeps its row, vector and clock; a new one is embedded and takes its clock
 * from the content it replaces (chunk-clock.ts). Throws when the write fails,
 * leaving the path as it was.
 */
export async function indexChunksIdempotent(
  db: InstanceType<typeof Database>,
  embeddingProvider: EmbeddingProvider | null,
  config: MemoryConfig,
  hasFts: boolean,
  hasVec: boolean,
  chunks: Chunk[],
  virtualPath: string,
  source: string,
  options: IndexWriteOptions = {},
): Promise<{ added: number; removed: number; unchanged: number }> {
  // For a real file the stamp is the sync pass's own "<mtimeMs>:<size>". An
  // opaque stamp there never matched, so every sync pass indexed the file again.
  const stamp = options.stamp ?? fileStamp(virtualPath);
  const force = options.force === true;
  for (const chunk of chunks) {
    chunk.metadata = withChunkProvenance(source, chunk.metadata ?? {});
  }
  await dropOldCopies(db, hasFts, hasVec, virtualPath);
  const { toInsert } = planChunkWrites(db, chunks, virtualPath, source, force);
  const unembedded = await embedForIndex(db, embeddingProvider, config, toInsert, virtualPath, source);

  const result = db.transaction(() => {
    if (stamp && supersededRead(db, virtualPath, stamp)) return { added: 0, removed: 0, unchanged: countRows(db, virtualPath) };
    // Decided again here, not from the read before the embedding await: two
    // re-indexes of one path in flight both planned the same insert and both
    // made it, so an entity page came back twice in one search (2026-10-18).
    const plan = planChunkWrites(db, chunks, virtualPath, source, force);
    refreshKeptChunks(db, plan, source);
    if (plan.toDelete.length || plan.toInsert.length) replaceChunks(db, hasFts, hasVec, plan, chunks, virtualPath, source);
    stampFile(db, virtualPath, source, stamp, plan.toDelete.length + plan.toInsert.length > 0);
    return {
      added: plan.toInsert.length,
      removed: plan.toDelete.length,
      unchanged: plan.existing.length - plan.toDelete.length,
    };
  }).immediate();
  if (unembedded > 0) options.onUnembedded?.();
  return result;
}

/** True when this read of a file must not be written: the file is gone, or a
 *  later read of it, the one on disk now, is already indexed. */
function supersededRead(db: InstanceType<typeof Database>, path: string, stamp: FileStamp): boolean {
  const onDisk = fileStamp(path);
  if (!onDisk) return true;
  if (onDisk.hash === stamp.hash) return false;
  const row = db.prepare("SELECT hash FROM files WHERE path = ?").get(path) as { hash: string } | undefined;
  return row?.hash === onDisk.hash;
}

function countRows(db: InstanceType<typeof Database>, path: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE path = ?").get(path) as { n: number }).n;
}

/** Recorded even when no chunk changed: a file touched without a change to its
 *  text would otherwise be read again by every sync pass. */
function stampFile(db: InstanceType<typeof Database>, path: string, source: string, stamp: FileStamp | null, changed: boolean): void {
  if (!changed) {
    if (!stamp) return;
    const row = db.prepare("SELECT hash FROM files WHERE path = ?").get(path) as { hash: string } | undefined;
    if (row?.hash === stamp.hash) return;
  }
  const now = Date.now();
  const { hash, mtime, size } = stamp ?? { hash: `idempotent:${now}`, mtime: now, size: 0 };
  db.prepare("INSERT OR REPLACE INTO files (path, source, hash, mtime, size) VALUES (?, ?, ?, ?, ?)").run(path, source, hash, mtime, size);
}

function replaceChunks(
  db: InstanceType<typeof Database>, hasFts: boolean, hasVec: boolean,
  plan: ChunkWritePlan, chunks: Chunk[], path: string, source: string,
): void {
  const prior = db.prepare(`SELECT content_hash AS hash, text, start_line AS startLine, end_line AS endLine,
    updated_at AS age, COALESCE(changed_at, updated_at) AS changed FROM chunks WHERE path = ? ORDER BY start_line, end_line, id`).all(path) as PriorChunk[];
  const clockOf = chunkClocks(prior, chunks, source, Date.now());

  const delChunk = db.prepare("DELETE FROM chunks WHERE id = ?");
  const delFts = hasFts ? db.prepare("DELETE FROM chunks_fts WHERE rowid = ?") : null;
  const delVec = hasVec ? db.prepare("DELETE FROM chunks_vec WHERE chunk_id = ?") : null;
  for (const row of plan.toDelete) {
    if (delFts) try { delFts.run(row.id); } catch {}
    if (delVec) try { delVec.run(row.id); } catch {}
    delChunk.run(row.id);
  }

  const insertChunk = db.prepare(`
    INSERT INTO chunks (path, source, start_line, end_line, text, hash, content_hash, embedding, updated_at, changed_at, metadata, session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = hasFts ? db.prepare("INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)") : null;
  const insertVec = hasVec ? db.prepare("INSERT INTO chunks_vec (chunk_id, embedding) VALUES (?, ?)") : null;
  for (const chunk of plan.toInsert) {
    const clock = clockOf(chunk);
    const id = insertChunk.run(
      path, source, chunk.startLine, chunk.endLine, chunk.text, chunk.hash, chunk.hash,
      chunk.embedding ? encodeEmbedding(chunk.embedding) : null, clock.age, clock.changed,
      chunk.metadata ? JSON.stringify(chunk.metadata) : null,
      chunk.metadata?.session_id ?? null
    ).lastInsertRowid;
    if (insertFts) try { insertFts.run(id, chunk.text); } catch {}
    if (insertVec && chunk.embedding) {
      try { insertVec.run(id, new Float32Array(chunk.embedding)); } catch {}
    }
  }
}

/** True when the conversation is already imported. Given `messageCount`, an
 *  import that recorded fewer messages does not count: the conversation grew
 *  since (a coding session that was resumed), so it is indexed again in place. */
export function isConversationIngested(
  db: InstanceType<typeof Database>,
  conversationId: string,
  messageCount?: number
): boolean {
  const row = db.prepare("SELECT message_count FROM conversation_ingest_log WHERE conversation_id = ?").get(conversationId) as { message_count: number | null } | undefined;
  if (!row) return false;
  return messageCount === undefined || (row.message_count ?? 0) >= messageCount;
}

export function markConversationIngested(
  db: InstanceType<typeof Database>,
  conversationId: string,
  title: string,
  createTime: number,
  messageCount: number,
  sourceFormat: string
): void {
  db.prepare(
    "INSERT OR REPLACE INTO conversation_ingest_log (conversation_id, title, create_time, message_count, source_format, ingested_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(conversationId, title, createTime, messageCount, sourceFormat, Date.now());
}

export function getIngestStats(
  db: InstanceType<typeof Database>
): { total: number; byFormat: Record<string, number> } {
  const total = (db.prepare("SELECT COUNT(*) as c FROM conversation_ingest_log").get() as { c: number }).c;
  const rows = db.prepare("SELECT source_format, COUNT(*) as c FROM conversation_ingest_log GROUP BY source_format").all() as Array<{ source_format: string; c: number }>;
  const byFormat: Record<string, number> = {};
  for (const r of rows) byFormat[r.source_format] = r.c;
  return { total, byFormat };
}

export interface IngestSourceSummary {
  source: string;
  conversations: number;
  messages: number;
  firstIngestedAt: number;
  lastIngestedAt: number;
}

export function getIngestSummary(
  db: InstanceType<typeof Database>
): IngestSourceSummary[] {
  return db.prepare(
    `SELECT source_format AS source,
            COUNT(*) AS conversations,
            COALESCE(SUM(message_count), 0) AS messages,
            MIN(ingested_at) AS firstIngestedAt,
            MAX(ingested_at) AS lastIngestedAt
       FROM conversation_ingest_log
       GROUP BY source_format
       ORDER BY lastIngestedAt DESC`
  ).all() as IngestSourceSummary[];
}

export function listConversationIdsBySource(
  db: InstanceType<typeof Database>,
  source: string
): string[] {
  const rows = db.prepare(
    "SELECT conversation_id FROM conversation_ingest_log WHERE source_format = ?"
  ).all(source) as Array<{ conversation_id: string }>;
  return rows.map(r => r.conversation_id);
}

export function listConversationIdsSince(
  db: InstanceType<typeof Database>,
  sinceMs: number
): Array<{ conversation_id: string; source_format: string; ingested_at: number; title: string | null }> {
  return db.prepare(
    `SELECT conversation_id, source_format, ingested_at, title
       FROM conversation_ingest_log
       WHERE ingested_at >= ?
       ORDER BY ingested_at DESC`
  ).all(sinceMs) as Array<{ conversation_id: string; source_format: string; ingested_at: number; title: string | null }>;
}

interface StoredChunk {
  id: number;
  content_hash: string | null;
  metadata: string | null;
  source: string;
  start_line: number;
  end_line: number;
  updated_at: number;
}

interface ChunkWritePlan {
  existing: StoredChunk[];
  toDelete: StoredChunk[];
  toInsert: Chunk[];
  kept: Array<{ row: StoredChunk; chunk: Chunk }>;
}

/** Which rows of `virtualPath` go and which chunks come in, from the rows as
 *  they are now. One row per distinct chunk: of rows with the same text the
 *  oldest is kept and the others are deleted. Keeping every row whose hash was
 *  still incoming let duplicates written by older indexers survive every
 *  re-index — 298 groups (449 extra rows) on one install, each hit shown twice
 *  (2026-10-13). An import is read back whole from its chunks (import-recall.ts
 *  readImportConversation), so there an exchange said twice is two chunks. */
function planChunkWrites(db: InstanceType<typeof Database>, chunks: Chunk[], virtualPath: string, source: string, force: boolean): ChunkWritePlan {
  const key = (hash: string, startLine: number) => source === "import" ? `${hash}@${startLine}` : hash;
  const existing = db
    .prepare("SELECT id, content_hash, metadata, source, start_line, end_line, updated_at FROM chunks WHERE path = ?")
    .all(virtualPath) as StoredChunk[];
  const incoming = new Map<string, Chunk>();
  for (const c of chunks) if (!incoming.has(key(c.hash, c.startLine))) incoming.set(key(c.hash, c.startLine), c);
  if (force) return { existing, toDelete: existing, toInsert: [...incoming.values()], kept: [] };

  const keptByKey = new Map<string, StoredChunk>();
  for (const row of existing) {
    if (!row.content_hash) continue;
    const k = key(row.content_hash, row.start_line);
    const kept = keptByKey.get(k);
    if (incoming.has(k) && (!kept || row.updated_at < kept.updated_at)) keptByKey.set(k, row);
  }
  const keptIds = new Set([...keptByKey.values()].map((r) => r.id));
  return {
    existing,
    toDelete: existing.filter((r) => !keptIds.has(r.id)),
    toInsert: [...incoming].filter(([k]) => !keptByKey.has(k)).map(([, c]) => c),
    kept: [...keptByKey].map(([k, row]) => ({ row, chunk: incoming.get(k)! })),
  };
}

/** Where a chunk sits and what its source says about it (a session chunk's
 *  provenance comes from its messages' rows) can change while its text does
 *  not: re-dating a transcript, or a section pushed down by one above it. Text,
 *  embedding and clock stay as they are. */
function refreshKeptChunks(db: InstanceType<typeof Database>, plan: ChunkWritePlan, source: string): void {
  const refresh = db.prepare("UPDATE chunks SET metadata = ?, session_id = ?, source = ?, start_line = ?, end_line = ? WHERE id = ?");
  for (const { row, chunk } of plan.kept) {
    const metadata = chunk.metadata ? JSON.stringify(chunk.metadata) : null;
    if (row.metadata === metadata && row.source === source && row.start_line === chunk.startLine && row.end_line === chunk.endLine) continue;
    refresh.run(metadata, chunk.metadata?.session_id ?? null, source, chunk.startLine, chunk.endLine, row.id);
  }
}

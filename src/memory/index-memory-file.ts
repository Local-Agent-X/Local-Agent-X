/**
 * Bringing one file's chunks up to date: read it, cut it, hand the chunks to
 * the index writer. The write-through indexers (universal-index.ts) and the
 * sync pass (index-sync.ts) differ only in how they notice a file changed;
 * from there on both call this.
 *
 * The file is read in one step, without giving up the thread. Windows refuses to
 * replace a file that anyone has open, so a read still in flight when the next
 * save rewrote an entity page put that rewrite off, and search went on finding
 * a fact the user had just asked to forget. A walk over many files hands the
 * event loop back between them (universal-index-backfill.ts, index-sync.ts).
 */
import { basename } from "node:path";
import type { Chunk } from "./types.js";
import type { IndexResult } from "./universal-index-backfill.js";
import { fileStamp, type IndexWriteOptions } from "./index-ingest.js";
import { buildSessionChunks } from "./chunking.js";
import { chunkMemoryFile, type ChunkLimits, type DocumentSource } from "./chunk-documents.js";
import { readSessionLogRows } from "./session-log-rows.js";
import { safeReadTextFile } from "./utils.js";

/** Every kind of memory that is a file the index reads itself. */
export type FileSource = "session" | Exclude<DocumentSource, "project-doc" | "inbox">;

export interface IndexFileOptions {
  /** Rewrite every chunk, not only those whose text changed. */
  force?: boolean;
}

export type WriteChunks = (chunks: Chunk[], path: string, source: string, options: IndexWriteOptions) => Promise<IndexResult>;

const NOTHING: IndexResult = { added: 0, removed: 0, unchanged: 0 };

export async function indexMemoryFile(
  write: WriteChunks, limits: ChunkLimits, path: string, source: FileSource, options: IndexFileOptions = {},
): Promise<IndexResult> {
  // Stamped before the read: a write that lands in between leaves an old
  // stamp, and the next pass reads the file again.
  const stamp = fileStamp(path);
  if (!stamp) return NOTHING; // gone since it was listed
  const chunks = fileChunks(path, source, limits);
  // Unreadable (locked, torn, binary): keep what is indexed and leave the file
  // unstamped, so it is tried again.
  if (!chunks) return NOTHING;
  return write(chunks, path, source, { ...options, stamp });
}

function fileChunks(path: string, source: FileSource, limits: ChunkLimits): Chunk[] | null {
  if (source === "session") {
    const chunks = buildSessionChunks(path, basename(path, ".jsonl")) as Chunk[];
    return chunks.length === 0 && readSessionLogRows(path) === null ? null : chunks;
  }
  const text = safeReadTextFile(path);
  return text === null ? null : chunkMemoryFile(source, path, text, limits);
}

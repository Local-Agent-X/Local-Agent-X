import { isHarnessRow } from "../harness-rows.js";
import { sentByOf } from "../sent-by.js";
import { join, sep } from "node:path";
import type Database from "better-sqlite3";
import type { Session } from "../types.js";
import type { MemoryConfig } from "./types.js";
import type { FileSource } from "./index-memory-file.js";
import { readLegacySessionBlob, readSessionLogRows } from "./session-log-rows.js";
import { redactForMemoryIndex } from "./utils.js";
import { yieldEventLoop } from "../util/time.js";
import { pruneEmbeddingCache } from "./index-embedding.js";
import { listMemoryFiles, listSessionFiles } from "./index-files.js";
import { dropOldCopies } from "./index-old-copies.js";
import { PROJECT_DOC_PATH_ROOT } from "./project-docs/paths.js";
import { INBOX_PATH_ROOT } from "./inbox-recall.js";

import { createLogger } from "../logger.js";
const logger = createLogger("memory.index-sync");

/**
 * Message rows in a session log. `.jsonl` (one row per line, `kind:"msg"`)
 * is the live format; the whole-file parse is the legacy `.json` shape. The
 * count gates the small-delta shortcut in syncIndex: a count that is always 0
 * made every grown session look "unchanged", so an appended turn (a synced
 * session catching up, for one) was never re-indexed.
 */
export function countSessionMessages(path: string): number {
  if (path.endsWith(".jsonl")) return (readSessionLogRows(path) ?? []).filter((row) => row.kind === "msg").length;
  return readLegacySessionBlob(path)?.messages?.length ?? 0;
}

/** How many message rows say who wrote them (sent-by.ts). */
function countSenderRecords(path: string): number {
  return (readSessionLogRows(path) ?? []).filter((row) => row.kind === "msg" && sentByOf(row.message) !== undefined).length;
}

export function flattenSession(path: string): string {
  try {
    const session = readLegacySessionBlob(path) as Session | null;
    if (!session) return "";
    const lines: string[] = [
      `Session: ${session.title}`,
      `Date: ${new Date(session.createdAt).toISOString()}`,
      "",
    ];

    for (const msg of session.messages) {
      if (isHarnessRow(msg)) continue; // harness prose is not indexed memory
      if (msg.role === "user" || msg.role === "assistant") {
        let content = "";
        if (typeof msg.content === "string") {
          content = msg.content;
        } else if (Array.isArray(msg.content)) {
          content = (msg.content as Array<{ type: string; text?: string }>)
            .filter((p) => p.type === "text" && p.text)
            .map((p) => p.text)
            .join("\n");
        }
        if (content) {
          const safe = redactForMemoryIndex(content);
          lines.push(`[${msg.role}] ${safe}`);
          lines.push("");
        }
      }
    }

    return lines.join("\n");
  } catch {
    return "";
  }
}

export function removeFile(
  db: InstanceType<typeof Database>,
  hasFts: boolean,
  hasVec: boolean,
  path: string
): void {
  const doRemove = db.transaction(() => {
    const chunks = db
      .prepare("SELECT id FROM chunks WHERE path = ?")
      .all(path) as { id: number }[];

    if (chunks.length > 0) {
      if (hasFts) {
        for (const { id } of chunks) {
          try {
            db.prepare("DELETE FROM chunks_fts WHERE rowid = ?").run(id);
          } catch {}
        }
      }
      if (hasVec) {
        for (const { id } of chunks) {
          try {
            db.prepare("DELETE FROM chunks_vec WHERE chunk_id = ?").run(id);
          } catch {}
        }
      }
      db.prepare("DELETE FROM chunks WHERE path = ?").run(path);
    }

    db.prepare("DELETE FROM files WHERE path = ?").run(path);
  });

  doRemove();
}

/**
 * Re-point an indexed file to a new on-disk location, keeping every chunk
 * (fts/vec rows are keyed by chunk id, so they follow automatically).
 *
 * Used by session archival: archiveOldSessions moves the transcript to
 * sessions-archive/, and without this the next sync's removed-path sweep
 * would see the old path gone and permanently delete the session's embedded
 * memory — violating archive-never-delete in substance. Returns true when a
 * files row existed (false = the session was never indexed; nothing to do).
 */
export function repointFile(
  db: InstanceType<typeof Database>,
  oldPath: string,
  newPath: string
): boolean {
  const doRepoint = db.transaction((): boolean => {
    const r = db.prepare("UPDATE files SET path = ? WHERE path = ?").run(newPath, oldPath);
    if (r.changes === 0) return false;
    db.prepare("UPDATE chunks SET path = ? WHERE path = ?").run(newPath, oldPath);
    return true;
  });
  return doRepoint();
}

export interface SyncDeps {
  db: InstanceType<typeof Database>;
  /** Bring one changed file's chunks up to date (index-memory-file.ts). */
  indexFile(path: string, source: FileSource): Promise<unknown>;
  /** Whether chunks written now would get no vector (embedding-reach.ts). */
  embedderWithheld(): boolean;
  config: MemoryConfig;
  hasFts: boolean;
  hasVec: boolean;
  memoryDir: string;
  dataDir: string;
  sessionDeltas: Map<string, { lastSize: number; lastMessageCount: number; lastSenderRecords?: number }>;
  dirtyRef: { value: boolean };
  syncInProgressRef: { value: boolean };
}

export async function syncIndex(deps: SyncDeps): Promise<void> {
  if (!deps.dirtyRef.value) return;
  if (deps.syncInProgressRef.value) return;
  deps.syncInProgressRef.value = true;
  deps.dirtyRef.value = false;

  try {
    const memoryFiles = listMemoryFiles(deps.memoryDir);
    const sessionFiles = listSessionFiles(deps.dataDir);
    const allFiles = [...memoryFiles, ...sessionFiles];

    for (const file of allFiles) {
      const existing = deps.db
        .prepare("SELECT hash FROM files WHERE path = ?")
        .get(file.path) as { hash: string } | undefined;

      if (existing && existing.hash === file.hash) continue;
      // Queued to be cut again (a blank stamp), its text already searchable. A
      // pass a private chat's search started would trade its vectors for none.
      if (existing?.hash === "" && deps.embedderWithheld()) {
        deps.dirtyRef.value = true;
        continue;
      }

      if (file.source === "session" && existing) {
        const delta = deps.sessionDeltas.get(file.path);
        if (delta) {
          const sizeDiff = file.size - delta.lastSize;
          const msgCount = countSessionMessages(file.path);
          const senderRecords = countSenderRecords(file.path);
          // More records than new messages: one arrived for a message already indexed.
          const olderSaysWho = senderRecords - (delta.lastSenderRecords ?? senderRecords) > Math.max(0, msgCount - delta.lastMessageCount);

          if (
            !olderSaysWho &&
            sizeDiff > 0 &&
            sizeDiff < deps.config.sessionDeltaBytes &&
            msgCount >= delta.lastMessageCount
          ) {
            deps.db
              .prepare("UPDATE files SET hash = ?, mtime = ?, size = ? WHERE path = ?")
              .run(file.hash, file.mtime, file.size, file.path);
            deps.sessionDeltas.set(file.path, {
              lastSize: file.size,
              lastMessageCount: msgCount,
              lastSenderRecords: senderRecords,
            });
            continue;
          }
        }
      }

      try {
        await deps.indexFile(file.path, file.source as FileSource);
      } catch (e) {
        if (!deps.db.open) throw e; // the index was closed under the pass
        // One file's trouble must not keep the files after it, or the sweep of
        // removed ones below, from being done. It stays unstamped: tried again.
        logger.error(`[memory] Could not index ${file.path}, kept as it was:`, (e as Error).message);
        deps.dirtyRef.value = true;
        await yieldEventLoop();
        continue;
      }
      // A pass over many changed files runs beside chats and searches.
      await yieldEventLoop();

      if (file.source === "session") {
        deps.sessionDeltas.set(file.path, {
          lastSize: file.size,
          lastMessageCount: countSessionMessages(file.path),
          lastSenderRecords: countSenderRecords(file.path),
        });
      }
    }

    const allPaths = new Set(allFiles.map((f) => f.path));
    // Archived session transcripts are frozen cold storage: never rescanned
    // (listSessionFiles only walks sessions/), so without this exemption the
    // sweep below would delete their repointed chunks on the first sync after
    // archival — permanently, since nothing re-indexes the archive. Project
    // documents live outside the memory dir too; project-docs/ removes them.
    const archivePrefix = join(deps.dataDir, "sessions-archive") + sep;
    const dbFiles = deps.db.prepare("SELECT path FROM files").all() as { path: string }[];
    for (const { path } of dbFiles) {
      if (
        !allPaths.has(path) &&
        !path.startsWith("import/") &&
        !path.startsWith(PROJECT_DOC_PATH_ROOT) &&
        // Inbox items have no file behind them either (inbox-recall.ts).
        !path.startsWith(INBOX_PATH_ROOT) &&
        !path.startsWith(archivePrefix)
      ) {
        await dropOldCopies(deps.db, deps.hasFts, deps.hasVec, path);
        removeFile(deps.db, deps.hasFts, deps.hasVec, path);
      }
    }

    pruneEmbeddingCache(deps.db, deps.config);
  } catch (e) {
    logger.error("[memory] Sync failed:", (e as Error).message);
    deps.dirtyRef.value = true;
  } finally {
    deps.syncInProgressRef.value = false;
  }
}

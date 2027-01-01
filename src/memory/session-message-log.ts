/**
 * Session message log — single source of truth for chat conversation history.
 *
 * Each session is one `~/.lax/sessions/{id}.jsonl` file:
 *   - First line: `{"kind":"meta", id, title, createdAt, updatedAt, ...}`
 *   - Subsequent lines: `{"kind":"msg", message: <ChatCompletionMessageParam>, createdAt}`
 *
 * The file is rewritten atomically on save (via atomicWriteFileSync). Multiple
 * meta lines may exist in degenerate cases (manual edits, partial writes); the
 * reader treats the LAST meta line in the file as authoritative.
 *
 * Why this exists: the legacy single-blob `{id}.json` format made
 * `session.messages` a parallel source of truth alongside per-op
 * `op-messages.jsonl`. The two stores updated at different times by different
 * code paths, and short replies ("yes") could land before the prior turn's
 * `session.messages` write reached disk — losing the question the reply was
 * answering. The jsonl format gives us one file per session with a
 * deterministic projection, eliminating the divergence.
 *
 * Migration: `migrateAllLegacy()` converts every `{id}.json` to `{id}.jsonl`
 * and renames the original to `{id}.json.pre-migration` as a safety net. The
 * function is idempotent — re-running on an already-migrated dir is a no-op.
 */

import { isHarnessRow } from "../harness-rows.js";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "./utils.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Session } from "../types.js";
import { isCompactionSummaryText } from "../types.js";
import { parseSentMessageIds } from "../broker-transport/vendor/message-ids.js";

export type { SessionMetaRow, SessionMessageRow, SessionSummaryRow, SessionCheckpointRow, SessionLogRow } from "./session-log-rows.js";
import { readLegacySessionBlob, readSessionLogRows, type SessionLogRow, type SessionMetaRow, type SessionMessageRow, type SessionSummaryRow, type SessionCheckpointRow } from "./session-log-rows.js";

/** Pre-Item-3 meta shape — kept only so logs migrated by the previous
 *  Phase 2 step (which wrote `compactedSummary`/`compactedAt` onto the
 *  meta line) still project correctly. New writes never include these. */
interface LegacyCompactionMeta {
  compactedSummary?: string;
  compactedAt?: number;
}

const JSONL_SUFFIX = ".jsonl";
const LEGACY_SUFFIX = ".json";
const PRE_MIGRATION_SUFFIX = ".json.pre-migration";

function jsonlPath(dir: string, id: string): string {
  return join(dir, id + JSONL_SUFFIX);
}

function legacyJsonPath(dir: string, id: string): string {
  return join(dir, id + LEGACY_SUFFIX);
}

export function sessionLogExists(dir: string, id: string): boolean {
  return existsSync(jsonlPath(dir, id));
}

/** Changes with every write of the session's log; null when it has none. */
export function sessionLogStamp(dir: string, id: string): string | null {
  const stat = statSync(jsonlPath(dir, id), { throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : null;
}

/**
 * Read a session's jsonl file and project it into the in-memory Session
 * shape, applying any compaction summary rows. Projection rule:
 *   - Walk every row in file order.
 *   - Maintain a `recentMsgs` buffer.
 *   - Each `msg` row appends to the buffer.
 *   - Each `summary` row clears the buffer and remembers its content
 *     (latest summary wins).
 *   - Final messages = `[{role:"system", content: latestSummary}, ...recentMsgs]`
 *     when any summary was seen, else just `recentMsgs`.
 *
 * Backward-compat: pre-Item-3 logs stored `compactedSummary`/`compactedAt`
 * on the meta line. If those are present and no `summary` row exists,
 * synthesise the projection from them.
 */
import { provenanceForWrite, recordMessageProvenance } from "./session-message-provenance.js";
export { recordMessageProvenance, messageProvenance } from "./session-message-provenance.js";

export function readSessionLog(dir: string, id: string): Session | null {
  const p = jsonlPath(dir, id);
  if (!existsSync(p)) return null;
  const rows = readSessionLogRows(p);
  if (!rows) return null;
  let meta: SessionMetaRow | null = null;
  let legacyCompaction: LegacyCompactionMeta = {};
  let recentMsgs: ChatCompletionMessageParam[] = [];
  let summaryContent: string | null = null;
  let checkpoint: { summary: string; coversThrough: number } | null = null;

  for (const row of rows) {
    if (row.kind === "meta") {
      meta = row;
      const legacy = row as SessionMetaRow & LegacyCompactionMeta;
      if (typeof legacy.compactedSummary === "string") legacyCompaction.compactedSummary = legacy.compactedSummary;
      if (typeof legacy.compactedAt === "number") legacyCompaction.compactedAt = legacy.compactedAt;
    } else if (row.kind === "msg" && row.message) {
      recentMsgs.push(row.message);
      recordMessageProvenance(row.message, {
        id: typeof row.id === "string" ? row.id : undefined,
        createdAt: typeof row.createdAt === "string" ? row.createdAt : undefined,
        timeUnknown: row.timeUnknown,
        sentIds: parseSentMessageIds(row.sentIds),
      });
    } else if (row.kind === "summary") {
      summaryContent = row.content;
      recentMsgs = [];
      // It stands for the rows before it, and so did a checkpoint read before
      // it. Only chats compacted before 2026-12-29 hold such a row.
      checkpoint = null;
    } else if (row.kind === "checkpoint") {
      checkpoint = { summary: row.summary, coversThrough: row.coversThrough };
    }
  }
  if (!meta) return null;

  // Apply legacy meta-stored compaction if no summary row was present.
  // Pre-Item-3 logs kept the FULL message history with `compactedAt` as a
  // slice hint; synthesise the same projection by trimming the buffer.
  if (summaryContent === null && legacyCompaction.compactedSummary && typeof legacyCompaction.compactedAt === "number") {
    summaryContent = legacyCompaction.compactedSummary;
    recentMsgs = recentMsgs.slice(legacyCompaction.compactedAt);
  }

  const projectedMessages: ChatCompletionMessageParam[] = summaryContent !== null
    ? [{ role: "system", content: summaryContent } as ChatCompletionMessageParam, ...recentMsgs]
    : recentMsgs;

  // A retract can shorten the transcript under a checkpoint. Trust it only
  // while it still describes rows that exist; otherwise the model would be
  // handed a summary covering messages nobody has.
  const liveCheckpoint =
    checkpoint && checkpoint.coversThrough > 0 && checkpoint.coversThrough <= projectedMessages.length
      ? checkpoint
      : null;

  return {
    id: meta.id,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    ...(meta.projectId ? { projectId: meta.projectId } : {}),
    ...(meta.mode === "code" ? { mode: meta.mode } : {}),
    ...(meta.folder ? { folder: meta.folder } : {}),
    ...(meta.forkedFrom ? { forkedFrom: meta.forkedFrom } : {}),
    ...(meta.removedAt ? { removedAt: meta.removedAt } : {}),
    ...(meta.restoredAt ? { restoredAt: meta.restoredAt } : {}),
    ...(meta.filedAt ? { filedAt: meta.filedAt } : {}),
    messages: projectedMessages,
    ...(liveCheckpoint ? { compactionCheckpoint: liveCheckpoint } : {}),
  };
}

/** The stored transcript projected for the chat UI — lives in
 *  session-ui-projection.ts; re-exported here because every caller already
 *  imports it from this module. */
export { projectSessionForUI } from "./session-ui-projection.js";
import { projectSessionForUI } from "./session-ui-projection.js";
import { attachReplyNotes, deleteReplyNotes, readReplyNotes } from "./reply-notes.js";

/** Disk-read convenience: load + project. Equivalent to
 *  `readSessionLog(...).then(projectSessionForUI)`. */
export function readSessionLogForUI(dir: string, id: string): Session | null {
  const session = readSessionLog(dir, id);
  return session ? withReplyNotes(projectSessionForUI(session), dir) : null;
}

/** A projected chat with the notes that landed on its replies after they
 *  ended (reply-notes.ts): the screen's copy only, never the model's. */
export function withReplyNotes(session: Session, dir: string): Session {
  return { ...session, messages: attachReplyNotes(session.messages as Array<Session["messages"][number] & { role: string }>, readReplyNotes(dir, session.id)) };
}

/**
 * Atomically rewrite a session's jsonl file from a Session value.
 *
 * If `session.messages[0]` is a system message starting with the
 * compaction marker, it's written back as a `summary` row (with the
 * remaining messages as msg rows) so the next read projects the
 * compaction state correctly. Other system messages are written as
 * regular msg rows.
 */
export function writeSessionLog(dir: string, session: Session): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const meta: SessionMetaRow = {
    kind: "meta",
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.projectId ? { projectId: session.projectId } : {}),
    ...(session.mode === "code" ? { mode: session.mode } : {}),
    ...(session.folder ? { folder: session.folder } : {}),
    ...(session.forkedFrom ? { forkedFrom: session.forkedFrom } : {}),
    ...(session.removedAt ? { removedAt: session.removedAt } : {}),
    ...(session.restoredAt ? { restoredAt: session.restoredAt } : {}),
    ...(session.filedAt ? { filedAt: session.filedAt } : {}),
  };

  const lines: string[] = [JSON.stringify(meta)];
  const now = new Date().toISOString();

  const first = session.messages[0];
  const compactionLeader =
    first &&
    first.role === "system" &&
    isCompactionSummaryText(first.content);

  if (compactionLeader) {
    // Write the summary FIRST so that on read its "clear buffer + set
    // summary" effect leaves only the trailing msg rows visible, and
    // they project back to the same `[system_summary, ...tail]` shape.
    const summaryRow: SessionSummaryRow = {
      kind: "summary",
      content: first.content as string,
      createdAt: now,
    };
    lines.push(JSON.stringify(summaryRow));
    for (const m of session.messages.slice(1)) {
      const row: SessionMessageRow = { kind: "msg", message: m, ...provenanceForWrite(m, now) };
      lines.push(JSON.stringify(row));
    }
  } else {
    for (const m of session.messages) {
      const row: SessionMessageRow = { kind: "msg", message: m, ...provenanceForWrite(m, now) };
      lines.push(JSON.stringify(row));
    }
  }
  // Beside an older chat's summary row too: it counts that row as the first.
  if (session.compactionCheckpoint && session.compactionCheckpoint.coversThrough > 0) {
    // LAST: it describes a count of the msg rows above it and, unlike a summary
    // row, changes nothing about how they are read.
    const checkpointRow: SessionCheckpointRow = {
      kind: "checkpoint",
      summary: session.compactionCheckpoint.summary,
      coversThrough: session.compactionCheckpoint.coversThrough,
      createdAt: now,
    };
    lines.push(JSON.stringify(checkpointRow));
  }
  atomicWriteFileSync(jsonlPath(dir, session.id), lines.join("\n") + "\n");
}

export function deleteSessionLog(dir: string, id: string): void {
  const p = jsonlPath(dir, id);
  if (existsSync(p)) {
    try { unlinkSync(p); } catch { /* best-effort */ }
  }
  const backup = join(dir, id + PRE_MIGRATION_SUFFIX);
  if (existsSync(backup)) {
    try { unlinkSync(backup); } catch { /* best-effort */ }
  }
  deleteReplyNotes(dir, id);
}

/** List every session id that has a jsonl file in the directory. */
export function listSessionIds(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(f => f.endsWith(JSONL_SUFFIX) && !f.startsWith("."))
    .map(f => f.slice(0, -JSONL_SUFFIX.length));
}

/**
 * Migrate one legacy `{id}.json` to `{id}.jsonl`. Returns true if migrated.
 *
 * Legacy sessions with `compactedSummary` / `compactedAt` get their
 * compaction projected into a leading `system` message (matching the
 * new in-memory shape) before write — the .jsonl writer then emits that
 * leader as a `summary` row, preserving compaction across the migration.
 */
export function migrateLegacyJsonToJsonl(dir: string, id: string): boolean {
  const newPath = jsonlPath(dir, id);
  const oldPath = legacyJsonPath(dir, id);
  if (existsSync(newPath)) return false;
  if (!existsSync(oldPath)) return false;
  let parsed = readLegacySessionBlob(oldPath) as (Session & LegacyCompactionMeta) | null;
  if (!parsed || typeof parsed.id !== "string") return false;

  // Project legacy compactedSummary/compactedAt into a leading system
  // message so the new writer emits a real `summary` row.
  if (
    parsed.compactedSummary &&
    typeof parsed.compactedAt === "number" &&
    parsed.compactedAt > 0 &&
    Array.isArray(parsed.messages) &&
    parsed.compactedAt < parsed.messages.length
  ) {
    const tail = parsed.messages.slice(parsed.compactedAt);
    parsed = {
      ...parsed,
      messages: [
        { role: "system", content: parsed.compactedSummary } as ChatCompletionMessageParam,
        ...tail,
      ],
    };
  }

  writeSessionLog(dir, parsed as Session);
  try {
    renameSync(oldPath, oldPath + ".pre-migration");
  } catch {
    /* best-effort — the jsonl is the new source of truth, the legacy file
       is at worst a duplicate that's now ignored by readers. */
  }
  return true;
}

/**
 * Idempotent on-startup migration. Scans the dir for legacy `{id}.json`
 * files (excluding `.metadata.json`/`.pre-migration` siblings); converts
 * each to `{id}.jsonl` if not already present.
 */
export function migrateAllLegacy(dir: string): { migrated: number; skipped: number } {
  if (!existsSync(dir)) return { migrated: 0, skipped: 0 };
  const files = readdirSync(dir).filter(
    f => f.endsWith(LEGACY_SUFFIX) && !f.startsWith(".") && !f.endsWith(".pre-migration"),
  );
  let migrated = 0;
  let skipped = 0;
  for (const f of files) {
    const id = f.slice(0, -LEGACY_SUFFIX.length);
    if (migrateLegacyJsonToJsonl(dir, id)) migrated++;
    else skipped++;
  }
  return { migrated, skipped };
}

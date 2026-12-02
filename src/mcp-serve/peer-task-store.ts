// The tasks `ask` answers with, kept on disk so task_status answers after the
// turn ends and after this machine restarts, the way a bridge message's
// receipt is kept (server/inbound-delivery-store.ts): the request, the op its
// turn ran as, and the reply once there is one.
//
// One small JSON file per task under `<lax data dir>/mcp-serve-tasks/`, named
// by its id (TASK_ID_RE, so a caller's string never becomes a path), written
// whole through the canonical atomic writer, readable by this user only. A
// record holds who asked (the peer's id), the thread, where the turn stands
// as the peer is told it, the op id, and the reply as sent (masked and
// capped) or the fixed words for how it failed: never the message, and never
// anything of a step it waits on. Records older than KEEP_DAYS are swept
// once a day, which bounds the folder: one record per ask, each reply at most
// PEER_TURN_LIMITS.replyChars (32,000 characters), so at most turnsPerDay x
// KEEP_DAYS records a peer: about 190 MB of plain English text at the default
// 200 a day, up to three times that for other scripts, and more for a peer
// whose turnsPerDay was raised. No agent file tool
// writes here (security/layer/lax-data-catalog.ts, "blocked"): a rewritten
// record would hand a caller another reply, or another caller's task.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { ensureDurableDirectory } from "../persistence/durable-directory.js";
import { atomicWriteFileSync } from "../util/json-store.js";

/** Where a peer's turn stands, as the peer is told it. */
export type PeerTaskStatus = "running" | "needs_approval" | "done" | "failed";

const STATUSES: readonly PeerTaskStatus[] = ["running", "needs_approval", "done", "failed"];

export interface PeerTaskRecord {
  schemaVersion: 1;
  task: string;
  peerId: string;
  thread: string;
  sessionId: string;
  status: PeerTaskStatus;
  /** The turn's op, once it has one. */
  opId?: string;
  /** The reply as sent: masked and capped. On `done` only. */
  reply?: string;
  /** The reply may carry this machine's owner's private content; it is sent with the reply (the owner's answer to Q3). On `done` only. */
  private?: true;
  /** The fixed words for how it failed. On `failed` only. */
  error?: string;
  startedAt: string;
  /** When its turn ended, written by the process that ran it; absent while
   *  it runs and when the turn ended with this machine. */
  endedAt?: string;
  updatedAt: string;
}

/** A task id as `ask` mints it (peer-turn.ts). */
export const TASK_ID_RE = /^ptask_[0-9a-f]{24}$/;

const TASKS_DIR = "mcp-serve-tasks";
/** The threads that answered with the owner's private content (markPeerThreadPrivate). */
const PRIVATE_THREADS_DIR = "private-threads";
const KEEP_DAYS = 30;
const DAY_MS = 86_400_000;

let dirOverride: string | null = null;
let sweptDay = "";

function tasksDir(): string {
  return dirOverride ?? join(getLaxDir(), TASKS_DIR);
}

function recordPath(task: string): string {
  return join(tasksDir(), `${task}.json`);
}

function isRecord(v: unknown): v is PeerTaskRecord {
  const r = v as PeerTaskRecord;
  return !!r && r.schemaVersion === 1 && typeof r.task === "string" && TASK_ID_RE.test(r.task)
    && typeof r.peerId === "string" && typeof r.thread === "string" && typeof r.sessionId === "string"
    && STATUSES.includes(r.status) && typeof r.startedAt === "string" && typeof r.updatedAt === "string"
    && (r.opId === undefined || typeof r.opId === "string")
    && (r.reply === undefined || typeof r.reply === "string")
    && (r.private === undefined || r.private === true)
    && (r.error === undefined || typeof r.error === "string")
    && (r.endedAt === undefined || typeof r.endedAt === "string");
}

/** Delete the records last written more than KEEP_DAYS ago, once a day. */
function sweepOldRecords(dir: string): void {
  const today = new Date().toISOString().slice(0, 10);
  if (sweptDay === today) return;
  sweptDay = today;
  const oldest = Date.now() - KEEP_DAYS * DAY_MS;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      if (statSync(join(dir, name)).mtimeMs < oldest) rmSync(join(dir, name), { force: true });
    } catch { /* swept by another writer */ }
  }
}

/** Write a task's record whole. Throws when it cannot be written. A reply
 *  marked private marks its thread too, first (markPeerThreadPrivate). */
export function writePeerTaskRecord(record: PeerTaskRecord): void {
  if (!TASK_ID_RE.test(record.task)) throw new Error("not a task id");
  const dir = tasksDir();
  ensureDurableDirectory(dir);
  sweepOldRecords(dir);
  if (record.status === "done" && record.private) markPeerThreadPrivate(record.sessionId);
  atomicWriteFileSync(recordPath(record.task), JSON.stringify(record), { mode: 0o600 });
}

/** Where a thread's private mark is kept: by a hash of its session id, so the id never becomes a path. */
function privateThreadPath(sessionId: string): string {
  return join(tasksDir(), PRIVATE_THREADS_DIR, createHash("sha256").update(sessionId, "utf-8").digest("hex").slice(0, 32));
}

/**
 * The thread `sessionId` answered with this machine's owner's private content
 * once: every later reply in it is marked too, after a restart included, since
 * its transcript still holds what it read (the reads this process records,
 * data-lineage/private-content.ts, go with the process). Kept for as long as
 * the records' folder is, never swept: a thread keeps its history.
 */
export function markPeerThreadPrivate(sessionId: string): void {
  const path = privateThreadPath(sessionId);
  if (existsSync(path)) return;
  ensureDurableDirectory(join(tasksDir(), PRIVATE_THREADS_DIR));
  atomicWriteFileSync(path, "", { mode: 0o600 });
}

/** Whether the thread `sessionId` answered with private content before (markPeerThreadPrivate). */
export function peerThreadPrivate(sessionId: string): boolean {
  return existsSync(privateThreadPath(sessionId));
}

/** A task's record, or null for an id that is not one, no record, or one that will not read. */
export function readPeerTaskRecord(task: string): PeerTaskRecord | null {
  if (!TASK_ID_RE.test(task)) return null;
  const path = recordPath(task);
  if (!existsSync(path)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return isRecord(value) && value.task === task ? value : null;
  } catch {
    return null;
  }
}

/** Test seam: where the records live. */
export function _setPeerTaskStoreForTest(dir: string | null): void {
  dirOverride = dir;
  sweptDay = "";
}

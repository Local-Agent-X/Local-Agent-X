/**
 * Per-op metadata persistence.
 *
 * operation.json holds the Op's stable identity and lifecycle state. The
 * supervisor's source of truth for "what ops exist and what's their
 * status." Updated atomically (tmp + rename) on every status change.
 *
 * Writes happen on the supervisor side; the worker only reads the Op as
 * part of the IPC assign-op payload. So this module only needs to be
 * importable from the parent process.
 */

import {
  existsSync,
  writeFileSync,
  readFileSync,
  renameSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { opDir } from "./event-log.js";
import type { Op, OpStatus } from "./types.js";
import { randomId } from "../util/ids.js";
import type { AtomicWriteOperations } from "../util/json-store.js";
import { operationRecordPath, readOperationRecord, writeOperationRecord } from "./operation-record-file.js";

import { createLogger } from "../logger.js";
import { OP_TYPE } from "./op-types.js";
import { acquireFolderLock } from "../persistence/folder-lock.js";
const logger = createLogger("workers.op-store");

export const OPS_BASE = join(getLaxDir(), "operations");

/** What this module writes to operation.json, and the one shape it reads back. */
export const OP_RECORD_KIND = "op";
export const OP_SCHEMA_VERSION = 1;

/**
 * The Op in a parsed operation.json, or null when the file holds another
 * record: autopilot's Operation (kind "autopilot", or — before kinds were
 * stamped — a record with a `goal` and no `task`), or an Op written by a
 * newer build. ~55 callers used to cast the parse blindly, so an autopilot
 * record came back as an Op with no `task`.
 */
export function parseOp(raw: unknown, opId: string): Op | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (record.kind !== undefined && record.kind !== OP_RECORD_KIND) return null;
  if (typeof record.schemaVersion === "number" && record.schemaVersion > OP_SCHEMA_VERSION) {
    logger.warn(`[op-store] ${opId} is schema version ${record.schemaVersion}; this build reads ${OP_SCHEMA_VERSION} — skipped`);
    return null;
  }
  // The one field every reader of an Op dereferences, and the one an
  // autopilot record never carries. A minimal pre-kind Op (id, type, task,
  // lane, status) is still an Op.
  if (record.kind === undefined && typeof record.task !== "string") return null;
  return record as unknown as Op;
}

/**
 * Interactive HOST-turn op types: the op executing the current tool-calling
 * turn (a chat turn or a voice turn). The per-session "is a peer op already
 * running?" (op_submit_async) and "most recent live op" (op_kill) guards MUST
 * exclude these — otherwise a tool called from inside the host turn counts its
 * own parent as a blocking/target peer. chat_turn was excluded but voice_turn
 * was missed, so op_submit_async self-blocked in voice: it never spawned a
 * worker and the model read the BLOCKED text aloud as "already running."
 */
export function isInteractiveHostOpType(type: string): boolean {
  return type === OP_TYPE.chatTurn || type === OP_TYPE.voiceTurn;
}

type StrictWriteFailurePoint = "before_write" | "before_rename";
let strictWriteFailureForTest: {
  error: NodeJS.ErrnoException;
  point: StrictWriteFailurePoint;
  attempt: number;
  seen: number;
} | null = null;

export function _setStrictOpWriteFailureForTest(
  error: NodeJS.ErrnoException | null,
  point: StrictWriteFailurePoint = "before_write",
  attempt = 1,
): void {
  strictWriteFailureForTest = error ? { error, point, attempt, seen: 0 } : null;
}

export function writeOp(op: Op): void {
  const error = attemptWriteOp(op, false);
  if (error) logger.warn(`[op-store] failed to write op ${op.id}: ${error.message}`);
}

/** Strict lease/recovery persistence. Unlike writeOp, failure is observable. */
export function writeOpStrict(op: Op): boolean {
  const error = attemptWriteOp(op, true);
  if (error) logger.warn(`[op-store] strict write failed for ${op.id}: ${error.message}`);
  return error === null;
}

// Routed through the canonical atomic write rather than a local tmp+rename:
// on Windows a rename over a destination another process holds open fails with
// EPERM, and a bare renameSync has no answer to that. Measured on an idle
// Windows box: 0% of renames fail with no concurrent reader, 5-34% with one.
// A dropped write here silently loses an Op's lifecycle transition, so the
// bounded contention retry in atomicWriteFileSync is load-bearing, not polish.
// The write itself (flushed, then renamed in) is operation-record-file.ts's.
function attemptWriteOp(op: Op, strict: boolean): Error | null {
  const record: Op = { kind: OP_RECORD_KIND, schemaVersion: OP_SCHEMA_VERSION, ...op };
  try {
    writeOperationRecord(opDir(op.id), JSON.stringify(record, null, 2), injectedWriteFailure(strict));
    return null;
  } catch (e) {
    return e as Error;
  }
}

/**
 * Test seam: fail one strict write at a chosen point. `seen` advances once per
 * strict write and never per rename retry, so `attempt: 2` still selects the
 * second write rather than the second attempt inside a single write.
 */
function injectedWriteFailure(strict: boolean): AtomicWriteOperations | undefined {
  const failure = strict ? strictWriteFailureForTest : null;
  if (!failure) return undefined;
  if (++failure.seen !== failure.attempt) return undefined;
  return {
    write: (path, data, opts) => {
      if (failure.point === "before_write") throw failure.error;
      writeFileSync(path, data, opts);
    },
    rename: (source, destination) => {
      if (failure.point === "before_rename") throw failure.error;
      renameSync(source, destination);
    },
    unlink: path => rmSync(path, { force: true }),
  };
}

const LOCK_WAIT_MS = 500;
/** How long withOpLock waits. Its callers' writes may not be skipped, and a
 *  dead holder's lock is reclaimed, so only a live writer in another process
 *  (a slow disk, a stalled event loop) holds it this long. */
let lockWaitWriteMs = 10_000;

export type OpLockResult<T> =
  | { acquired: true; value: T }
  | { acquired: false };

/**
 * Serialize a read→modify→write sequence on an op's operation.json across
 * processes (two servers sharing one ~/.lax), under the shared folder lock
 * (persistence/folder-lock.ts). Contention never executes the mutation unlocked.
 */
export function tryWithOpLock<T>(opId: string, fn: () => T, waitMs = LOCK_WAIT_MS): OpLockResult<T> {
  const lockPath = join(opDir(opId), "operation.lock");
  let release: (() => void) | null;
  try {
    release = acquireFolderLock(lockPath, waitMs);
  } catch (e) {
    logger.warn(`[op-store] cannot create lock for ${opId}: ${(e as Error).message}`);
    return { acquired: false };
  }
  if (!release) {
    logger.warn(`[op-store] lock timeout for ${opId}; mutation skipped`);
    return { acquired: false };
  }
  try { return { acquired: true, value: fn() }; } finally { release(); }
}

/** The op's lock could not be taken in time; the mutation did not run. */
export class OpLockUnavailableError extends Error {
  constructor(public readonly opId: string) {
    super(`operation ${opId} is locked by another writer; the change was not made`);
    this.name = "OpLockUnavailableError";
  }
}

/**
 * The lock for a write that must not be skipped: waits longer than the
 * try-lock, and throws OpLockUnavailableError rather than run the mutation
 * unlocked, which let two processes interleave operation.json or hand out the
 * same event seq. Lease ownership uses tryWithOpLock and decides itself.
 * An op with no directory yet has no lock to take; its first write creates it.
 */
export function withOpLock<T>(opId: string, fn: () => T): T {
  if (!existsSync(opDir(opId))) return fn();
  const result = tryWithOpLock(opId, fn, lockWaitWriteMs);
  if (result.acquired) return result.value;
  throw new OpLockUnavailableError(opId);
}

/** Test seam: how long withOpLock waits. */
export function _setWriteLockWaitForTest(ms: number | null): void {
  lockWaitWriteMs = ms ?? 10_000;
}

export function readOp(opId: string): Op | null {
  const raw = readOperationRecord(opDir(opId), opId);
  return raw === undefined ? null : parseOp(raw, opId);
}

/** Every op ever run, parsed. Not for a server path: on a store of a few
 *  thousand ops this is seconds on the one thread and hundreds of megabytes
 *  held. Ask op-index.ts (opsWhere) or listRecentOps instead; this stays for
 *  tests and one-off tooling. */
export function listOps(): Op[] {
  if (!existsSync(OPS_BASE)) return [];
  const dirs = readdirSync(OPS_BASE);
  const out: Op[] = [];
  for (const d of dirs) {
    const op = readOp(d);
    if (op) out.push(op);
  }
  // Newest first. Coerce because at least one writer persists createdAt as a
  // number (autopilot op_ap_*); .localeCompare on a number throws.
  return out.sort((a, b) => String(b.startedAt || b.createdAt).localeCompare(String(a.startedAt || a.createdAt)));
}

/** Bounded persistence query for callers that need only recently mutated ops.
 * It orders by operation.json metadata before decoding any persisted payload. */
export function listRecentOps(limit: number): Op[] {
  if (!existsSync(OPS_BASE) || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const candidates: Array<{ id: string; mtimeMs: number }> = [];
  for (const id of readdirSync(OPS_BASE)) {
    try {
      const stat = statSync(operationRecordPath(join(OPS_BASE, id)));
      if (stat.isFile()) candidates.push({ id, mtimeMs: stat.mtimeMs });
    } catch { /* concurrently removed or incomplete op */ }
  }
  return candidates
    .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit)
    .map(({ id }) => readOp(id))
    .filter((op): op is Op => op !== null);
}

/** Convenience: update just the status field + a few common transition fields. */
export function setOpStatus(opId: string, status: OpStatus, extras: Partial<Op> = {}): Op | null {
  return withOpLock(opId, () => {
    const op = readOp(opId);
    if (!op) return null;
    const updated: Op = { ...op, ...extras, status };
    if (status === "running" && !updated.startedAt) updated.startedAt = new Date().toISOString();
    if ((status === "completed" || status === "failed" || status === "cancelled") && !updated.completedAt) {
      updated.completedAt = new Date().toISOString();
    }
    writeOp(updated);
    return updated;
  });
}

/**
 * Restrict an op-id prefix to a filesystem-safe charset before it becomes a
 * path segment under the operations root. The prefix is seeded by the op
 * "type", which is model-controlled at the op_submit_async seam
 * (ops/tools/shared.ts) — so path metacharacters (`..`, `/`, `\`, drive
 * colons, NULs) must never survive into opDir()'s join(). Disallowed runs
 * collapse to a single `_`; an all-unsafe prefix falls back to `op`.
 */
export function sanitizeIdPrefix(prefix: string, fallback = "op"): string {
  const safe = prefix.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return safe || fallback;
}

export function newOpId(prefix = "op"): string {
  return randomId(sanitizeIdPrefix(prefix));
}

/** The statuses an op never leaves: the state machine has no transition out of them. */
export const TERMINAL_STATUSES: readonly OpStatus[] = ["completed", "failed", "cancelled"];

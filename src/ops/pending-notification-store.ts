/**
 * The pending-notification queues on disk (pending-notifications.ts owns them).
 *
 * A result waits in its chat's queue until that chat's next turn reads it, and
 * the queue lived in memory only. A chat that was not woken (it had asked the
 * user something, or its work was unattended) could hold results for half an
 * hour, and a restart in that time erased them: on 2026-12-24 three workers'
 * reports were lost that way at one restart, and the notice that a fourth had
 * been interrupted was lost at the next, twelve minutes later. The chat was
 * told nothing and started the same work again.
 *
 * So every change to the queues is written through, and a new process starts
 * from what the last one left. Only the queues: the re-delegation history is a
 * thirty-minute guard that a restart may forget.
 *
 * What the last process had handed to a turn and that turn had not recorded
 * (`handed`) is read back as waiting: the turn ended with its process. If that
 * turn is picked up again, its chat may be told of the same result twice,
 * which is the side to err on: told twice, never not at all.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import { atomicWriteFileSync } from "../util/json-store.js";
import type { PendingNotification } from "./pending-notifications.js";

const logger = createLogger("ops.pending-notification-store");

const STATUSES = new Set<string>(["completed", "partial", "failed", "cancelled"]);

function storePath(): string {
  return join(getLaxDir(), "pending-notifications.json");
}

function isNotification(value: unknown): value is PendingNotification {
  const n = value as Partial<PendingNotification> | null;
  return !!n && typeof n === "object" && typeof n.opId === "string" && typeof n.status === "string" && STATUSES.has(n.status)
    && typeof n.summary === "string" && typeof n.task === "string" && typeof n.completedAt === "number" && Array.isArray(n.filesChanged);
}

function waitingAgain(n: PendingNotification): PendingNotification {
  const waiting = { ...n };
  delete waiting.handed;
  return waiting;
}

/** The queues the last process left; none when there is no readable file. */
export function loadPendingQueues(): Map<string, PendingNotification[]> {
  const queues = new Map<string, PendingNotification[]>();
  try {
    if (!existsSync(storePath())) return queues;
    const raw: unknown = JSON.parse(readFileSync(storePath(), "utf-8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return queues;
    for (const [sessionId, list] of Object.entries(raw as Record<string, unknown>)) {
      const kept = Array.isArray(list) ? list.filter(isNotification).map(waitingAgain) : [];
      if (sessionId && kept.length > 0) queues.set(sessionId, kept);
    }
  } catch (e) {
    logger.warn(`the pending notifications on disk could not be read: ${(e as Error).message}`);
  }
  return queues;
}

/** Write the queues through. A failed write loses nothing this process
 *  holds; a restart before the next good one would. */
export function savePendingQueues(queues: ReadonlyMap<string, readonly PendingNotification[]>): void {
  try {
    mkdirSync(getLaxDir(), { recursive: true });
    atomicWriteFileSync(storePath(), JSON.stringify(Object.fromEntries(queues)) + "\n");
  } catch (e) {
    logger.warn(`the pending notifications could not be written: ${(e as Error).message}`);
  }
}

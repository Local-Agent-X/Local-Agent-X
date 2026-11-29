/**
 * A finished run keeps what it did, not the chat it was handed.
 *
 * A chat or voice turn opens its message log with the whole conversation so
 * far, replayed for the model (`hist-` rows, chat-runner/seed-messages.ts).
 * The conversation itself lives in the session log (memory/session-message-
 * log.ts), so every turn wrote one more copy of it: on the owner's machine
 * (2026-11-29) 738 MB of the 762 MB of message logs were these copies, across
 * 5,877 runs.
 *
 * The copy is needed only while the run runs: the loop rebuilds each request
 * from it, and a run resumed after a restart starts from it. A finished run
 * never runs again (terminal states have no way out, state-machine.ts), and
 * every reader of a finished run skips the copy or wants only the run's own
 * rows. So once a run has finished its `hist-` rows are dropped; its own
 * request, replies, tool calls and results stay, as do its step records and
 * traces (which hold the prompt the model was sent).
 */
import { existsSync, readFileSync } from "node:fs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { opFactsOf, opIdsWhere, warmOpIndex } from "../ops/op-index.js";
import { readOp, tryWithOpLock } from "../ops/op-store.js";
import { writeFileDurably } from "../persistence/durable-directory.js";
import { createLogger } from "../logger.js";
import { opMessagesPath } from "./schema.js";
import { isSeededHistoryRow } from "./public/message-ids.js";

const logger = createLogger("canonical-loop.finished-op-history");

/** A line of the message log that is a replayed row of the chat. A line that
 *  does not parse is kept as it is: this pass only removes what it can read. */
function isReplayedHistoryLine(line: string): boolean {
  if (!line.includes(`"messageId"`)) return false;
  try {
    const row = JSON.parse(line) as { messageId?: unknown };
    return typeof row.messageId === "string" && isSeededHistoryRow(row.messageId);
  } catch {
    return false; // unreadable: kept as it is, never guessed at
  }
}

/**
 * Drop a finished run's replayed copy of the chat from its message log.
 * Returns the bytes removed: 0 when the run is still open, has no copy, or its
 * lock is held (the next pass tries again). Rewritten under the run's lock,
 * the lock every append takes, and replaced in one rename.
 */
export function dropReplayedHistory(opId: string): number {
  const op = readOp(opId);
  if (!op || opFactsOf(op).open) return 0;
  const path = opMessagesPath(opId);
  if (!existsSync(path)) return 0;
  const locked = tryWithOpLock(opId, () => {
    const text = readFileSync(path, "utf-8");
    const kept = text.split("\n").filter((line) => !isReplayedHistoryLine(line)).join("\n");
    if (kept.length === text.length) return 0;
    writeFileDurably(path, kept);
    return Buffer.byteLength(text) - Buffer.byteLength(kept);
  });
  return locked.acquired ? locked.value : 0;
}

export interface ReplayedHistoryTrim {
  /** Runs whose copy was removed on this pass. */
  trimmed: number;
  bytes: number;
  failed: number;
}

/** Drop the replayed chat from every finished run that still holds one. A
 *  run already trimmed costs one read of its (small) log. */
export async function dropFinishedRunsReplayedHistory(): Promise<ReplayedHistoryTrim> {
  const result: ReplayedHistoryTrim = { trimmed: 0, bytes: 0, failed: 0 };
  await warmOpIndex(); // the index fills in the background, not on this thread
  for (const id of opIdsWhere((facts) => !facts.open)) {
    try {
      const bytes = dropReplayedHistory(id);
      if (bytes > 0) { result.trimmed++; result.bytes += bytes; }
    } catch (e) {
      result.failed++;
      logger.warn(`[finished-op-history] could not trim ${id}: ${(e as Error).message}`);
    }
    // Each run is read and written synchronously; between runs the server
    // answers whatever is waiting.
    await yieldToEventLoop();
  }
  return result;
}

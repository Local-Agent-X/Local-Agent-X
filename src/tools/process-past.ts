/**
 * What the process_* tools say about a session that is no longer in memory:
 * one that ended and was forgotten, or one the app was cut off from when it
 * stopped. Read from the ledger (process-ledger.ts), so the answer is what
 * happened and never a guess at it.
 */
import type { ToolResult } from "../types.js";
import { ranFor } from "../ops/cut-off-notice.js";
import { lastKnownRunning, pastSession, type PastSession } from "./process-ledger.js";
import { tailLines } from "./process-session.js";
import { ok } from "./result-helpers.js";

function cutOffSentence({ record }: PastSession): string {
  const last = lastKnownRunning(record);
  const ran = last !== undefined ? `, ${ranFor(last - record.startedAt)} after it started` : "";
  const next = record.kept
    ? "It is a kept program, which Local Agent X starts again at each launch as a new session: process_list shows how it stands now."
    : "It did not finish and nothing started it again: run the command again if its result is still needed.";
  return `Local Agent X stopped while this command was running${ran}. ${next}`;
}

function exitedSentence({ record }: PastSession): string {
  const code = record.exitCode === null || record.exitCode === undefined ? "?" : String(record.exitCode);
  const ago = ranFor(Date.now() - (record.exitedAt ?? Date.now()));
  return `This session ended ${ago} ago with exit code ${code}, after running ${ranFor((record.exitedAt ?? record.startedAt) - record.startedAt)}.`;
}

/** What happened to a session memory no longer holds, in a sentence, with the
 *  command and folder to start it again; null when there is no record of it. */
export function pastSessionNote(sessionId: string): string | null {
  const past = pastSession(sessionId);
  if (!past) return null;
  const what = past.outcome === "cut-off" ? cutOffSentence(past) : exitedSentence(past);
  return `${what} Its command was \`${past.record.command}\`${past.record.cwd ? `, in ${past.record.cwd}` : ""}.`;
}

/** The process_status answer for such a session, or null. */
export function pastSessionStatus(sessionId: string, lines: number): ToolResult | null {
  const past = pastSession(sessionId);
  if (!past) return null;
  const { record } = past;
  const tail = record.tail ? tailLines(record.tail, lines) : "";
  const recorded = tail ? `\n\nIts last output, as recorded then:\n${tail}` : "\n\nNo output of it was recorded.";
  if (past.outcome === "cut-off") {
    return ok(`[${cutOffSentence(past)}]${recorded}`, {
      running: false,
      cut_off: true,
      ...(lastKnownRunning(record) !== undefined ? { duration_ms: lastKnownRunning(record)! - record.startedAt } : {}),
    });
  }
  return ok(`[${exitedSentence(past)} It is no longer held in memory.]${recorded}`, {
    running: false,
    exit_code: record.exitCode ?? null,
    duration_ms: (record.exitedAt ?? record.startedAt) - record.startedAt,
    from_record: true,
  });
}

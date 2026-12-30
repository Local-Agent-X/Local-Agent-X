/**
 * A message the user sends while the agent waits on a shell command is read
 * now, and the command keeps running.
 *
 * A message typed mid-turn is read at the agent's next step, after every tool
 * call of the current one has returned; a ten-minute polling loop kept "are
 * you stuck?" unread for ten minutes (2026-11-22). A queued message moves
 * each shell command the chat is waiting on into a process session (the same
 * kind process_start makes): the bash call returns at once with the output so
 * far, the agent's next step reads the message, and process_status reaches the
 * command when the agent wants its result. The command keeps its timeout.
 *
 * Only bash calls register; a run whose output is withheld or scrubbed for a
 * vault secret does not (its output rules live in the run), and neither does
 * any other tool: for those the message is read when the step ends.
 *
 * A long run moves the same way on its own. A command the model gave a
 * timeout past LONG_RUN_HANDOFF_MS moves to the background once it has run
 * that long: a model downloading 37 GB of weights gave bash a timeout long
 * enough to cover it, and the chat showed nothing for ten and a half minutes
 * until the user stopped it, sure it was looping (2026-12-10). The command
 * keeps its timeout, and the agent can tell the user it is running and check
 * on it. A command on bash's default two-minute timeout ends or times out as
 * before.
 */
import type { ToolResult } from "../types.js";
import type { CagedHandoffOutcome } from "./caged-spawn.js";
import { injectIdsToRead } from "../agent-loop/inject-queue.js";
import { endWaitWith } from "../tool-execution/cut-short.js";
import { adoptSession, tailLines } from "./process-session.js";
import { asyncSessionStarted } from "./result-helpers.js";

type Move = (why: HandoffReason) => void;
const WAITING = new Map<string, Set<Move>>();

/** How long a command with a longer timeout runs before it moves to the
 *  background: bash's own default timeout, so a command that would have
 *  timed out by default keeps going in the background instead. */
export const LONG_RUN_HANDOFF_MS = 120_000;

let longRunHandoffMs = LONG_RUN_HANDOFF_MS;

/** How long a command begun while a message of the owner's waits runs before it moves
 *  too. The message moves what runs when it comes; a step with three commands
 *  in a row then sat through the other two, and the message was read four
 *  minutes later (2026-12-28). A quick command still ends in the call. */
export const WAITING_MESSAGE_HANDOFF_MS = 3_000;

/** Test-only: shorten the long-run threshold so a test runs in seconds.
 *  `undefined` restores the default. */
export function _setLongRunHandoffMsForTest(ms: number | undefined): void {
  longRunHandoffMs = ms ?? LONG_RUN_HANDOFF_MS;
}

/** Why a command moved to the background: for a message, with the owner's button on its card, or on its own. */
export type HandoffReason = "send-now" | "by-hand" | "long-run";

/** A bash call the chat `sessionId` is waiting on: `signal` fires when the
 *  user sends a message now, or when a command whose `timeoutMs` is past
 *  `longRunAfterMs` has run that long; `reason` says which. `release` once
 *  the run settles, either way. */
export function holdForSendNow(
  sessionId: string | undefined,
  opts: { timeoutMs?: number; longRunAfterMs?: number } = {},
): { signal?: AbortSignal; release: () => void; reason: () => HandoffReason } {
  let why: HandoffReason = "send-now";
  const reason = (): HandoffReason => why;
  const after = opts.longRunAfterMs ?? longRunHandoffMs;
  const longRun = opts.timeoutMs !== undefined && opts.timeoutMs > after;
  if (!sessionId && !longRun) return { release: () => {}, reason };
  const hold = new AbortController();
  const move: Move = (forWhat) => { if (!hold.signal.aborted) { why = forWhat; hold.abort(); } };
  const timer = longRun ? setTimeout(() => move("long-run"), after) : null;
  timer?.unref?.();
  const held = sessionId ? WAITING.get(sessionId) ?? new Set<Move>() : null;
  if (sessionId && held) {
    held.add(move);
    WAITING.set(sessionId, held);
  }
  const forMessage = sessionId && injectIdsToRead(sessionId).length > 0 ? setTimeout(() => move("send-now"), WAITING_MESSAGE_HANDOFF_MS) : null;
  forMessage?.unref?.();
  const noWait = endWaitWith(() => move("send-now"));
  return {
    signal: hold.signal,
    reason,
    release: () => {
      if (timer) clearTimeout(timer);
      if (forMessage) clearTimeout(forMessage);
      noWait();
      if (!sessionId || !held) return;
      held.delete(move);
      if (held.size === 0 && WAITING.get(sessionId) === held) WAITING.delete(sessionId);
    },
  };
}

/** Move every shell command chat `sessionId` waits on to the background.
 *  Returns how many were moved: 0 means the agent is on another kind of step,
 *  and reads the message when that step ends. */
export function sendNow(sessionId: string, why: "send-now" | "by-hand" = "send-now"): number {
  const held = WAITING.get(sessionId);
  if (!held) return 0;
  WAITING.delete(sessionId);
  for (const move of held) move(why);
  return held.size;
}

/** The bash result for a command moved to the background: what it printed so
 *  far, and how to reach it. */
export function movedToBackgroundResult(
  run: CagedHandoffOutcome,
  command: string,
  cwd: string,
  timeoutMs: number,
  reason: HandoffReason = "send-now",
  forChat?: string,
): ToolResult {
  const startedAt = Date.now() - run.durationMs;
  const session = adoptSession(run.child, command, cwd, run.captured, startedAt, startedAt + timeoutMs, forChat);
  const soFar = tailLines((run.captured.stdout + (run.captured.stderr ? `\n[stderr]\n${run.captured.stderr}` : "")).trim(), 40);
  const id = session.sessionId;
  const ran = Math.round(run.durationMs / 1000);
  const keeps = `it keeps running until it ends or its ${Math.round(timeoutMs / 1000)}s timeout`;
  const status = `process_status({"session_id": "${id}"})`;
  const lead = reason === "long-run"
    ? `[Still running after ${ran}s, so this command moved to the background as process session ${id}; ${keeps}. ` +
      `Tell the user it is running and what it is doing, then check on it with ${status} until it ends.`
    : reason === "by-hand"
    ? `[Still running. The user moved this command to the background after ${ran}s, as process session ${id}; ${keeps}. ` +
      `Get its result with ${status}.`
    : `[Still running. The user sent a message, so after ${ran}s this command ` +
      `moved to the background as process session ${id}; ${keeps}. ` +
      `Read the user's message and answer it, then get this command's result with ${status}.`;
  return asyncSessionStarted(
    id,
    `${lead} Do not run it again: it is still going.]\n\nOutput so far:\n${soFar || "(none yet)"}`,
    { moved_to_background: true, moved_because: reason, duration_ms: run.durationMs },
  );
}

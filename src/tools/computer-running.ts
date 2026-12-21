/**
 * A `computer` action that keeps running after its result went back.
 *
 * A planned run of keys (a sequence, a held press) hands its result and look
 * back one model-think before it ends and keeps going, so the model plans the
 * next step while this one plays: the seconds it thinks are no longer seconds
 * the screen stands still (Handler mode stood still ~11 s between runs of a
 * game, 2026-12-20). The harness picks the moment, not the model: given the
 * choice (return_at_ms), a model under time pressure handed back just after
 * pausing the game itself, and nothing overlapped (Mac run, 2026-12-20). The
 * think it allows for is the chat's own, measured between a result and the
 * next call. A wait is left out: it exists to look after it.
 *
 * One action runs at a time per chat, in order: the next action waits for the
 * one still running, then starts the moment it ends, and its result opens
 * with how that one ended. A stop of the turn reaches it through the call's
 * signal; in a Handler turn the user's words stop it too, as they stop an
 * action in its batch (drive-mode/barge-in.ts).
 */
import type { ToolResult } from "../types.js";
import { hasInjects } from "../agent-loop/inject-queue.js";
import { isDriveTurn } from "../drive-mode/turn-surface.js";
import { USER_SPOKE } from "./input-driver.js";
import { SEQUENCE_TAP_MS } from "./key-sequence.js";

/** The latest an action may hand its result back. */
export const MAX_RETURN_AT_MS = 10_000;
const WORDS_POLL_MS = 100;

interface Running { done: Promise<ToolResult>; stop: (reason: unknown) => void; label: string }

const running = new Map<string, Running>();

/** A run shorter than this is not worth handing back early. */
export const MIN_OVERLAP_MS = 1_000;
/** The earliest hand-back, as a share of the run: a look taken sooner shows
 *  the screen before the run has done its work, so the model would plan the
 *  next run from where the last one started. */
export const EARLIEST_HAND_BACK_SHARE = 0.5;
/** The think allowed for before a chat has measured its own. */
export const DEFAULT_THINK_MS = 4_000;
const THINK_SAMPLES = 8;
/** A gap shorter than this is the next call of the same reply, not a think;
 *  a longer one than MAX_THINK_GAP_MS is the user or a pause, not a think. */
const BATCH_GAP_MS = 500;
const MAX_THINK_GAP_MS = 30_000;

const thinks = new Map<string, { last?: number; gaps: number[] }>();

/** A framed action's result went back to the model now. */
export function noteResultReturned(sessionId: string): void {
  const t = thinks.get(sessionId) ?? { gaps: [] };
  t.last = Date.now();
  thinks.set(sessionId, t);
}

/** A framed action was called now: the gap since the last result is a think. */
export function noteCallStarted(sessionId: string): void {
  const t = thinks.get(sessionId);
  if (t?.last === undefined) return;
  const gap = Date.now() - t.last;
  t.last = undefined;
  if (gap < BATCH_GAP_MS || gap > MAX_THINK_GAP_MS) return;
  t.gaps.push(gap);
  if (t.gaps.length > THINK_SAMPLES) t.gaps.shift();
}

/** How long this chat's model takes to answer a result: the median of its last thinks. */
export function thinkMs(sessionId: string): number {
  const gaps = [...(thinks.get(sessionId)?.gaps ?? [])].sort((a, b) => a - b);
  return gaps.length ? gaps[gaps.length >> 1] : DEFAULT_THINK_MS;
}

/** How long a planned run of keys lasts: a sequence's last key up, a held
 *  press's hold. 0 for any other action. */
export function plannedLengthMs(toolName: string, args: Record<string, unknown>): number {
  const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  if (toolName === "computer_press") return n(args.hold_ms);
  if (toolName !== "computer_sequence" || !Array.isArray(args.steps)) return 0;
  let end = 0;
  for (const step of args.steps as Array<Record<string, unknown>>) {
    end = Math.max(end, n(step?.at_ms) + (n(step?.hold_ms) || SEQUENCE_TAP_MS));
  }
  return end;
}

/** When to hand a run back: one think before it ends. 0 (the run plays to
 *  its end and the look comes after it) when the run is too short to gain
 *  anything, or when one think before the end comes too early in the run for
 *  its look to show what the run did. */
export function handBackAtMs(plannedMs: number, think: number): number {
  if (plannedMs < MIN_OVERLAP_MS) return 0;
  const at = plannedMs - think;
  if (at < plannedMs * EARLIEST_HAND_BACK_SHARE || at >= plannedMs - 100) return 0;
  return Math.min(at, MAX_RETURN_AT_MS);
}

/** True while this chat has an action still running. */
export function isRunning(sessionId: string): boolean {
  return running.has(sessionId);
}

/**
 * Wait for this chat's action still running, if any. Returns the line the
 * next result opens with ("" when nothing was running). A stop that comes
 * while waiting stops the running action too.
 */
export async function afterRunning(sessionId: string, signal?: AbortSignal): Promise<string> {
  const r = running.get(sessionId);
  if (!r) return "";
  const stop = () => r.stop(signal?.reason);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const result = await r.done;
    const how = String(result.content).split("\n")[0];
    return `The ${r.label} that was still running ${result.isError ? "ended: " : "finished: "}${how}`;
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * Run `act` and hand back after `returnAtMs`: its result when it ended by
 * then, else null while it keeps running (registered, so the next action
 * waits for it).
 */
export async function runReturningAt(
  sessionId: string, label: string, returnAtMs: number, signal: AbortSignal | undefined,
  act: (signal: AbortSignal) => Promise<ToolResult>,
): Promise<ToolResult | null> {
  const controller = new AbortController();
  const follow = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  signal?.addEventListener("abort", follow, { once: true });
  // The batch's barge-in ends with the batch, so a drive turn's action that
  // outlives it listens for the user's words itself.
  const words = isDriveTurn(sessionId)
    ? setInterval(() => { if (hasInjects(sessionId)) controller.abort(USER_SPOKE); }, WORDS_POLL_MS)
    : undefined;
  words?.unref?.();
  const done = act(controller.signal)
    .catch((e: unknown): ToolResult => ({ content: `Computer action failed: ${(e as Error).message}`, isError: true }))
    .finally(() => {
      clearInterval(words);
      signal?.removeEventListener("abort", follow);
      if (running.get(sessionId)?.done === done) running.delete(sessionId);
    });
  running.set(sessionId, { done, stop: (reason) => controller.abort(reason), label });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const handBack = new Promise<null>((r) => { timer = setTimeout(() => r(null), returnAtMs); });
  const first = await Promise.race([done, handBack]).finally(() => clearTimeout(timer));
  if (first) running.delete(sessionId);
  return first;
}

/**
 * A `computer` action that keeps running after its result went back.
 *
 * With return_at_ms, an action hands its result (and its look) back that far
 * in and keeps going, so the model plans the next step while this one plays:
 * the seconds it thinks are no longer seconds the screen stands still
 * (Handler mode stood still ~11 s between runs of a game, 2026-12-20). Any
 * long action gains from it: a run of keys, a long text being typed, a wait.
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

/** The latest an action may hand its result back. */
export const MAX_RETURN_AT_MS = 10_000;
const WORDS_POLL_MS = 100;

interface Running { done: Promise<ToolResult>; stop: (reason: unknown) => void; label: string }

const running = new Map<string, Running>();

/** The call's return_at_ms, 0 for none (0 filled in by a model is none). */
export function returnAtOf(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_RETURN_AT_MS, Math.round(n)) : 0;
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

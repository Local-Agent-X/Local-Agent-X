/**
 * While a submitted run has not started, say so, and what it waits for. The
 * scheduler leaves an op `pending` while a seat it needs is taken (the local
 * GPU runs one build job at a time), and a run that sent nothing read as
 * stalled on the Agents panel (habit-tracker, 2026-12-15). The first beat comes
 * one interval in, so a run that starts at once never shows as queued.
 */
import { readOp } from "../../ops/op-store.js";
import type { ServerEvent } from "../../types/server-events.js";

export const QUEUED_BEAT_MS = 30_000;

/** What a queued op waits for, from the seats it declared. */
export function queuedFor(resourceLocks: readonly string[] | undefined): string {
  return resourceLocks?.some((lock) => lock.startsWith("gpu:")) ? "the GPU" : "a free slot";
}

/** What an op parked by the provider recovery ladder waits for
 *  (turn-loop/provider-recovery-ladder.ts), from the wait it carries. */
export function parkedFor(reason: string): string {
  return reason === "rateLimit" ? "the model's rate limit to lift" : "the model provider to answer";
}

/** Beat while the op is still pending; returns the stop. */
export function beatWhileQueued(
  opId: string,
  onEvent: ((event: ServerEvent) => void) | undefined,
  everyMs = QUEUED_BEAT_MS,
): () => void {
  if (!onEvent) return () => {};
  const timer = setInterval(() => {
    const op = readOp(opId);
    const parked = op?.canonical?.providerWait;
    if (op?.status === "pending") onEvent({ type: "op_heartbeat", opId, phase: "queued", waitingFor: parked ? parkedFor(parked.reason) : queuedFor(op.resourceLocks) });
    else clearInterval(timer);
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

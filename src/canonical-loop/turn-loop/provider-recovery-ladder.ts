/**
 * The provider recovery ladder: the one owner of what a turn does when the
 * model provider failed it, and of the counts that bound it.
 *
 *  - WAIT. The provider is briefly down (a 5xx, overloaded, a timeout or a
 *    dropped connection, or a rate limit that says when it lifts) and the turn
 *    streamed, finalized and dispatched nothing. The turn ends asking the
 *    worker to park the op (DriveTurnResult.providerWait), which it does
 *    durably in worker-adapter-retry.ts (retryNotBefore + scheduleQueuedRetry),
 *    with a countdown the chat shows; the op is then sent again on the same
 *    provider and model. The schedule is the lane's provider-outage policy in
 *    ops/heartbeat.ts: chat about 2 minutes, every other lane about 10, each
 *    step jittered, and no step exceeds PROVIDER_WAIT_CAP_MS. A provider's own
 *    wait is a floor under a step and is waited in full: cut to the cap, it
 *    sent every op back while the limit still held (2026-12-07, an hour and
 *    forty minutes of 429s). One that would run past the lane's whole budget
 *    ends the op at once, saying when the limit lifts. A 429 also opens the
 *    model's line (rate-limit-line.ts): a background op waits its place in it,
 *    so ops come back one at a time, and the limit the provider named is
 *    logged. The count rides the op (canonical.providerWait), so
 *    a restart mid-wait resumes it from retryNotBefore. Stop cancels the parked
 *    op (control-api.ts wakes it, the worker ends it cancelled). Once the waits
 *    are spent the op fails `adapter_error_exhausted` with a reason a person
 *    can read.
 *  - RESUME. The turn had streamed (or asked for a tool) before it failed:
 *    nothing is waited for; adapter-throw-recovery.ts retracts the partial and
 *    tells the model to resume, bounded by the resume streak kept here.
 *
 * Never waited for: billing, auth, a missing model, a content filter, an
 * over-window request (compaction answers it), a malformed tool call, a
 * rate limit that does not say when it lifts, and a connection refused at a
 * loopback address: nothing is listening on this machine (a local runtime that
 * is not running), no wait starts it, and the turn fails fast through
 * adapter-throw-recovery.ts as it did before the ladder. A report the adapter itself
 * marked retryable (an internal runtime, not a provider: every transport
 * reports false) keeps the worker's re-queue under the op's own retry policy
 * (reported-adapter-recovery.ts), and the idle watchdog's stall keeps its own
 * answer. Nothing here changes the op's provider or model: runtime failover
 * stays the opt-in, non-interactive path in worker-adapter-retry.ts.
 */
import type { Op } from "../../ops/types.js";
import type { DriveTurnResult } from "./types.js";
import { emit } from "../event-emitter.js";
import { transitionOp } from "../state-machine.js";
import { CONTEXT_WINDOW_EXCEEDED_CODE } from "../adapter-contract.js";
import { classifyProviderError, type ErrorCategory } from "../../resilience-policy.js";
import { connectionRefusedOnLoopback, providerErrorFieldsOf, type ProviderErrorFields } from "../../provider-error.js";
import { noteRateLimited, takePlaceInLine } from "../../rate-limit-line.js";
import { createLogger } from "../../logger.js";
import {
  getProviderOutagePolicy,
  providerOutageBudgetMs,
  PROVIDER_OUTAGE_JITTER,
  PROVIDER_WAIT_CAP_MS,
} from "../../ops/heartbeat.js";

/** What the failed model call had already done. */
export interface TurnActivity {
  streamed: boolean;
  finalized: number;
  toolCalls: number;
  observedTools: number;
}

/** One park, for the worker to apply (worker-adapter-retry.ts). */
export interface ProviderWaitPlan {
  /** This wait, 1-based. */
  attempt: number;
  /** The lane's most waits. */
  of: number;
  waitMs: number;
  /** Every wait of this outage so far, this one included. */
  waitedMs: number;
  reason: ErrorCategory;
}

/** The failures a short wait cures without any word from the provider. */
const WAITED_OUT: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>(["network", "timeout", "overload"]);

const logger = createLogger("canonical-loop.provider-recovery-ladder");

/** A failed call as the ladder reads it: a reported adapter error, or a throw. */
type FailedCall = { code?: string; message: string; retryable?: boolean } & ProviderErrorFields;

function failedCallOf(error: unknown): FailedCall {
  if (error instanceof Error) return { message: error.message, ...providerErrorFieldsOf(error) };
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") return error as FailedCall;
  return { message: String(error) };
}

function didAnything(activity: TurnActivity): boolean {
  return activity.streamed || activity.finalized > 0 || activity.toolCalls > 0 || activity.observedTools > 0;
}

/**
 * The outage this failure is, when the ladder waits it out: its category and
 * the provider's own wait, if it said one. Null for anything else, and for a
 * turn that had already produced something.
 */
export function providerOutageCategory(error: unknown, activity: TurnActivity): { category: ErrorCategory; retryAfterMs?: number } | null {
  if (didAnything(activity)) return null;
  const failed = failedCallOf(error);
  if (failed.retryable === true || failed.code === "stalled" || failed.code === CONTEXT_WINDOW_EXCEEDED_CODE) return null;
  // Nothing listening on this machine: a local runtime that is not running.
  // Only when nothing replied: a remote gateway's 5xx that reports its own
  // upstream refusal is an outage like any other.
  if (failed.statusCode === undefined && connectionRefusedOnLoopback(error)) return null;
  const verdict = classifyProviderError(failed);
  const waits = WAITED_OUT.has(verdict.category) || (verdict.category === "rateLimit" && verdict.retryAfterMs !== undefined);
  return waits ? { category: verdict.category, retryAfterMs: verdict.retryAfterMs } : null;
}

/**
 * The wait before the lane's `attempt`-th re-send: its schedule step moved by
 * up to PROVIDER_OUTAGE_JITTER either way and never more than
 * PROVIDER_WAIT_CAP_MS, or the provider's own wait when that is longer (a
 * provider that asks for 1 s while it is down still gets the step). The
 * provider's wait is not cut: planProviderWait bounds it by the lane's budget.
 */
export function providerWaitMs(lane: string | undefined, attempt: number, retryAfterMs?: number, random: () => number = Math.random): number {
  const steps = getProviderOutagePolicy(lane).backoffMs;
  const base = steps[Math.min(Math.max(attempt, 1), steps.length) - 1];
  const step = Math.min(Math.round(base * (1 + PROVIDER_OUTAGE_JITTER * (2 * random() - 1))), PROVIDER_WAIT_CAP_MS);
  return Math.max(step, retryAfterMs ?? 0);
}

export type ProviderWaitDecision =
  | { kind: "wait"; plan: ProviderWaitPlan }
  /** `liftsInMs`: the provider's wait ran past the lane's whole budget, so none was started. */
  | { kind: "exhausted"; waits: number; waitedMs: number; liftsInMs?: number };

/**
 * The next wait of the outage `op` is in, from the count it carries: or
 * exhausted, once the lane's waits are spent or the next one would run past
 * the lane's budget (a provider asking for long waits ends it sooner).
 */
export function planProviderWait(op: Op, reason: ErrorCategory, retryAfterMs?: number, random: () => number = Math.random): ProviderWaitDecision {
  const policy = getProviderOutagePolicy(op.lane);
  const prior = op.canonical?.providerWait;
  const waits = prior?.attempt ?? 0;
  const waitedMs = prior?.waitedMs ?? 0;
  const attempt = waits + 1;
  if (attempt > policy.maxRecoveryAttempts) return { kind: "exhausted", waits, waitedMs };
  const budget = providerOutageBudgetMs(op.lane);
  if (retryAfterMs !== undefined && retryAfterMs > budget) return { kind: "exhausted", waits, waitedMs, liftsInMs: retryAfterMs };
  const waitMs = providerWaitMs(op.lane, attempt, retryAfterMs, random);
  if (waits > 0 && waitedMs + waitMs > budget) return { kind: "exhausted", waits, waitedMs };
  return { kind: "wait", plan: { attempt, of: policy.maxRecoveryAttempts, waitMs, waitedMs: waitedMs + waitMs, reason } };
}

function exhaustedReason(waits: number, waitedMs: number, last: string, liftsInMs?: number): string {
  if (liftsInMs !== undefined) {
    const at = new Date(Date.now() + liftsInMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const inMinutes = Math.max(1, Math.round(liftsInMs / 60_000));
    return `The model provider's rate limit is spent and lifts in about ${inMinutes} minute${inMinutes === 1 ? "" : "s"} (at ${at}; ` +
      `last error: ${last.slice(0, 200)}). Stopping instead of retrying into it: try again then, or switch to another model.`;
  }
  const minutes = Math.max(1, Math.round(waitedMs / 60_000));
  const tries = `${waits} ${waits === 1 ? "retry" : "retries"}`;
  return `The model provider stayed unavailable for about ${minutes} minute${minutes === 1 ? "" : "s"} (${tries}; last error: ${last.slice(0, 200)}). Stopping: try again in a few minutes, or switch to another model.`;
}

/**
 * A 429 is logged with the limit its headers name, and opens (or lengthens)
 * the model's line. The wait a background op takes for its place in that line;
 * 0 for anything else, and on the interactive lane, which never queues behind
 * background work.
 */
function rateLimitLine(op: Op, category: ErrorCategory, retryAfterMs: number | undefined, rateLimit: string | undefined): number {
  if (category !== "rateLimit") return 0;
  const asked = retryAfterMs === undefined ? "no wait named" : `asked to wait ${Math.round(retryAfterMs / 1000)}s`;
  logger.warn(`[${op.id}] ${op.model ?? "model"} rate-limited (${asked}): ${rateLimit ?? "no rate-limit headers"}`);
  noteRateLimited(op.model, retryAfterMs, Date.now(), op.sessionId);
  return op.lane === "interactive" ? 0 : takePlaceInLine(op.model);
}

/**
 * The model call failed before the turn produced anything. When the provider
 * is briefly down, the turn ends asking the worker to park the op for the
 * next wait; once the lane's waits are spent, the op fails with a readable
 * reason. Undefined when this is not an outage the ladder waits out: the
 * caller's other recoveries apply. Deciding a wait writes nothing, so a turn
 * cancelled meanwhile is the worker's to end.
 */
export function recoverProviderOutage(op: Op, error: unknown, activity: TurnActivity, random: () => number = Math.random): DriveTurnResult | undefined {
  const outage = providerOutageCategory(error, activity);
  if (!outage) return undefined;
  const failed = failedCallOf(error);
  const lineWaitMs = rateLimitLine(op, outage.category, outage.retryAfterMs, failed.rateLimit);
  const decision = planProviderWait(op, outage.category, outage.retryAfterMs, random);
  if (decision.kind === "wait") {
    const extra = Math.max(0, lineWaitMs - decision.plan.waitMs);
    const plan = extra > 0 ? { ...decision.plan, waitMs: lineWaitMs, waitedMs: decision.plan.waitedMs + extra } : decision.plan;
    return {
      terminalReason: null, toolCount: 0, messageCount: 0, cancelled: false,
      retryCode: failed.code ?? "provider_unavailable", retryMessage: failed.message, providerWait: plan,
    };
  }
  const reason = exhaustedReason(decision.waits, decision.waitedMs, failed.message, decision.liftsInMs);
  emit(op.id, "error", { code: "adapter_error_exhausted", message: reason, retryable: false });
  // The outage is over for this op: a failed op keeps no wait to resume.
  if (op.canonical) {
    op.canonical.providerWait = null;
    op.canonical.retryNotBefore = null;
  }
  transitionOp(op, "failed", "adapter_error_exhausted", { learnedOutcome: "aborted" });
  return { terminalReason: "error", toolCount: 0, messageCount: 0, cancelled: false };
}

// Consecutive resumes per op of a turn that failed after it had streamed
// (adapter-throw-recovery.ts). In-memory by design: a worker crash or recovery
// resets the count, and op recovery has its own bound (ops/heartbeat.ts).
// Cleared by any model call that returned (model-call.ts) and when the cap is
// hit, so a provider hard-down mid-answer gives up after a few tries instead
// of spinning the op's whole wall-clock budget.
const resumeStreaks = new Map<string, number>();
export const RESUME_NUDGE_CAP = 2;

/** Count one more resume of `opId`'s turn: its number, or null once
 *  RESUME_NUDGE_CAP is spent (the streak then starts over). */
export function takeResumeAttempt(opId: string): number | null {
  const streak = (resumeStreaks.get(opId) ?? 0) + 1;
  if (streak > RESUME_NUDGE_CAP) {
    resumeStreaks.delete(opId);
    return null;
  }
  resumeStreaks.set(opId, streak);
  return streak;
}

/** The model call returned (success or reported error): the provider is responding again. */
export function clearAdapterThrowStreak(opId: string): void {
  resumeStreaks.delete(opId);
}

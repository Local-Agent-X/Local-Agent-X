/**
 * The provider recovery ladder: the one owner of what a turn does when the
 * model provider failed it, and of the counts that bound it.
 *
 *  - WAIT. The provider is briefly down (a 5xx, overloaded, a timeout or a
 *    dropped connection), refusing with a rate limit, or out of reach because
 *    the connection itself is down, and the turn
 *    streamed, finalized and dispatched nothing. The turn ends asking the
 *    worker to park the op (DriveTurnResult.providerWait), which it does
 *    durably in worker-adapter-retry.ts (retryNotBefore + scheduleQueuedRetry),
 *    with a countdown the chat shows; the op is then sent again on the same
 *    provider and model. The count rides the op (canonical.providerWait), so
 *    a restart mid-wait resumes it from retryNotBefore. Stop cancels the parked
 *    op (control-api.ts wakes it, the worker ends it cancelled), and a message
 *    the user sends to its chat sends it again at once (opSendParkedNow).
 *      An OUTAGE is waited on the lane's provider-outage policy in
 *    ops/heartbeat.ts: chat about 2 minutes, every other lane about 10, each
 *    step jittered, and no step exceeds PROVIDER_WAIT_CAP_MS. Once the waits
 *    are spent the op fails `adapter_error_exhausted` with a reason a person
 *    can read.
 *      A RATE LIMIT is waited until it lifts, on every lane: the op is paused,
 *    not failed. The provider's own wait is waited in full, however long (most
 *    of five hours on a subscription's window): cut short, it sent every op
 *    back while the limit still held (2026-12-07, an hour and forty minutes of
 *    429s), and treated as a reason to stop, it ended a night's run at its
 *    first refusal (below). A 429 that names no wait is asked again on
 *    RATE_LIMIT_PROBE_STEPS_MS, less and less often, until the provider
 *    answers. Only a limit that has held for RATE_LIMIT_WAIT_LIMIT_MS ends
 *    the op. A 429 also opens the model's line (rate-limit-line.ts): a
 *    background op waits its place in it, so ops come back one at a time, and
 *    the limit the provider named is logged.
 *      Before this, a 429 was waited only when it named a wait shorter than
 *    the lane's budget. On 2026-12-24 at 02:44 a subscription's limit refused
 *    with no wait named: the chat that led a night's work and its three
 *    workers each re-sent three times in ten seconds and failed, the limit
 *    lifted at about 06:15, and nothing ran until the owner typed at 11:47.
 *      A CONNECTION that is down is waited until it is back, on every lane:
 *    nothing answered at all (provider-error.ts connectionDown: the name did
 *    not resolve, no route, the connect went unanswered), so the internet is
 *    what failed, not the provider. It is asked on CONNECTION_PROBE_STEPS_MS
 *    and given up after CONNECTION_WAIT_LIMIT_MS. A connection that dropped
 *    once made (a reset), a host that refused, and a timeout waiting for a
 *    reply can each be the provider's doing, so they stay an outage; with the
 *    internet down, the next probe meets no route and moves to this wait.
 *  - RESUME. The turn had streamed (or asked for a tool) before it failed:
 *    nothing is waited for; adapter-throw-recovery.ts retracts the partial and
 *    tells the model to resume, bounded by the resume streak kept here. When
 *    the internet is still down, that re-sent call produces nothing and lands
 *    in the wait above.
 *
 * Never waited for: billing (a quota only paying lifts is billing, not a rate
 * limit: resilience-policy.ts), auth, a missing model, a content filter, an
 * over-window request (compaction answers it), a malformed tool call, and a
 * connection refused at a loopback address: nothing is listening on this machine (a local runtime that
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
import { modelServerName, wordsForPeople } from "./unreachable-provider.js";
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
  /** The lane's most waits; 0 for a rate limit or a connection that is down,
   *  whose waits are not counted out: each is waited until it is over. */
  of: number;
  waitMs: number;
  /** Every wait of this kind so far, this one included. */
  waitedMs: number;
  reason: ProviderWaitReason;
}

/** Why an op is parked: the failure's category, or the connection being down. */
export type ProviderWaitReason = ErrorCategory | "connection";

/** The kinds of wait, each with its own schedule, limit and count. */
type ProviderWaitKind = "outage" | "rateLimit" | "connection";

function waitKindOf(reason: string): ProviderWaitKind {
  return reason === "rateLimit" || reason === "connection" ? reason : "outage";
}

/** The categories a wait cures: an outage's, and a rate limit. */
const WAITED_OUT: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>(["network", "timeout", "overload", "rateLimit"]);

/**
 * The waits before each re-send of a rate-limited op: a floor under the
 * provider's own wait, and the whole wait when it named none. The last step
 * repeats. A limit that lifts within the minute costs one short wait; one that
 * holds for hours is asked four times an hour, and each ask is a request the
 * provider refuses without running.
 */
export const RATE_LIMIT_PROBE_STEPS_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000];
/** The longest a rate limit is waited for, its waits in sum: a day, which is
 *  also the longest single wait a provider is believed to ask for
 *  (provider-error.ts). Past it the op fails, saying so. */
export const RATE_LIMIT_WAIT_LIMIT_MS = 24 * 60 * 60_000;

/** The waits before each re-send of an op whose connection is down; the last
 *  step repeats. A probe that finds no route costs nothing, so the op is at
 *  most a few minutes behind the connection coming back. */
export const CONNECTION_PROBE_STEPS_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 180_000];
/** The longest a connection is waited for, its waits in sum. Past it the op
 *  fails, saying so. */
export const CONNECTION_WAIT_LIMIT_MS = 6 * 60 * 60_000;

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
 * The outage this failure is, when the ladder waits it out: its category (or
 * the connection being down) and the provider's own wait, if it said one. Null
 * for anything else, and for a turn that had already produced something.
 */
export function providerOutageCategory(error: unknown, activity: TurnActivity): { category: ProviderWaitReason; retryAfterMs?: number } | null {
  if (didAnything(activity)) return null;
  const failed = failedCallOf(error);
  if (failed.retryable === true || failed.code === "stalled" || failed.code === CONTEXT_WINDOW_EXCEEDED_CODE) return null;
  // Nothing listening on this machine: a local runtime that is not running.
  // Only when nothing replied: a remote gateway's 5xx that reports its own
  // upstream refusal is an outage like any other.
  if (failed.statusCode === undefined && connectionRefusedOnLoopback(error)) return null;
  if (failed.statusCode === undefined && failed.connectionDown) return { category: "connection" };
  const verdict = classifyProviderError(failed);
  return WAITED_OUT.has(verdict.category) ? { category: verdict.category, retryAfterMs: verdict.retryAfterMs } : null;
}

/** A schedule's `attempt`-th step (the last one repeats), moved by up to
 *  PROVIDER_OUTAGE_JITTER either way. */
function jitteredStep(steps: readonly number[], attempt: number, random: () => number): number {
  const base = steps[Math.min(Math.max(attempt, 1), steps.length) - 1];
  return Math.round(base * (1 + PROVIDER_OUTAGE_JITTER * (2 * random() - 1)));
}

/**
 * The wait before the lane's `attempt`-th re-send in an outage: its schedule
 * step, jittered and never more than PROVIDER_WAIT_CAP_MS, or the provider's
 * own wait when that is longer (a provider that asks for 1 s while it is down
 * still gets the step).
 */
export function providerWaitMs(lane: string | undefined, attempt: number, retryAfterMs?: number, random: () => number = Math.random): number {
  const step = Math.min(jitteredStep(getProviderOutagePolicy(lane).backoffMs, attempt, random), PROVIDER_WAIT_CAP_MS);
  return Math.max(step, retryAfterMs ?? 0);
}

/**
 * The wait before a rate-limited op's `attempt`-th re-send: the provider's own
 * wait, in full, or the probe step when that is longer or the provider named
 * none (a provider that asks for 1 s while its limit holds for an hour is not
 * asked every second).
 */
export function rateLimitWaitMs(attempt: number, retryAfterMs?: number, random: () => number = Math.random): number {
  return Math.max(jitteredStep(RATE_LIMIT_PROBE_STEPS_MS, attempt, random), retryAfterMs ?? 0);
}

export type ProviderWaitDecision =
  | { kind: "wait"; plan: ProviderWaitPlan }
  | { kind: "exhausted"; waits: number; waitedMs: number; reason: ProviderWaitReason };

/**
 * The next wait `op` takes, from the count it carries. An outage is exhausted
 * once the lane's waits are spent or the next one would run past the lane's
 * budget (a provider asking for long waits ends it sooner); a rate limit only
 * once it has held for RATE_LIMIT_WAIT_LIMIT_MS, and a connection once it has
 * been down for CONNECTION_WAIT_LIMIT_MS. The count is of one kind of
 * wait: an op that waited hours for a limit to lift has spent none of its
 * outage waits, and one that sat out a 503 has not begun waiting for a limit.
 */
export function planProviderWait(op: Op, reason: ProviderWaitReason, retryAfterMs?: number, random: () => number = Math.random): ProviderWaitDecision {
  const carried = op.canonical?.providerWait;
  const kind = waitKindOf(reason);
  const prior = carried && waitKindOf(carried.reason) === kind ? carried : null;
  const waits = prior?.attempt ?? 0;
  const waitedMs = prior?.waitedMs ?? 0;
  const attempt = waits + 1;
  if (kind !== "outage") {
    const rateLimited = kind === "rateLimit";
    const waitMs = rateLimited ? rateLimitWaitMs(attempt, retryAfterMs, random) : jitteredStep(CONNECTION_PROBE_STEPS_MS, attempt, random);
    if (waitedMs + waitMs > (rateLimited ? RATE_LIMIT_WAIT_LIMIT_MS : CONNECTION_WAIT_LIMIT_MS)) return { kind: "exhausted", waits, waitedMs, reason };
    return { kind: "wait", plan: { attempt, of: 0, waitMs, waitedMs: waitedMs + waitMs, reason } };
  }
  const policy = getProviderOutagePolicy(op.lane);
  if (attempt > policy.maxRecoveryAttempts) return { kind: "exhausted", waits, waitedMs, reason };
  const waitMs = providerWaitMs(op.lane, attempt, retryAfterMs, random);
  if (waits > 0 && waitedMs + waitMs > providerOutageBudgetMs(op.lane)) return { kind: "exhausted", waits, waitedMs, reason };
  return { kind: "wait", plan: { attempt, of: policy.maxRecoveryAttempts, waitMs, waitedMs: waitedMs + waitMs, reason } };
}

/** "about 6 hours", of a wait that is measured in hours. */
function aboutHours(ms: number): string {
  const hours = Math.max(1, Math.round(ms / 3_600_000));
  return `about ${hours} hour${hours === 1 ? "" : "s"}`;
}

function exhaustedReason(decision: Extract<ProviderWaitDecision, { kind: "exhausted" }>, last: string, name: string | null): string {
  const { waits, waitedMs } = decision;
  const provider = name ?? "The model provider";
  const tries = `${waits} ${waits === 1 ? "retry" : "retries"}`;
  const kind = waitKindOf(decision.reason);
  if (kind !== "outage") {
    const held = `for ${aboutHours(waitedMs)} (${tries}; last error: ${last.slice(0, 200)}). Stopping:`;
    return kind === "rateLimit"
      ? `${provider}'s rate limit held ${held} try again later, or switch to another model.`
      : `The connection to ${name ?? "the model provider"} stayed down ${held} try again once this computer is back online.`;
  }
  const minutes = Math.max(1, Math.round(waitedMs / 60_000));
  return `${provider} stayed unavailable for about ${minutes} minute${minutes === 1 ? "" : "s"} (${tries}; last error: ${last.slice(0, 200)}). Stopping: try again in a few minutes, or switch to another model.`;
}

/**
 * A 429 is logged with the limit its headers name, and opens (or lengthens)
 * the model's line, for `coolDownMs`: the provider's own wait, or this op's
 * next probe when it named none, so work that would start meanwhile starts
 * after the limit has been asked again instead of adding a call to it. The
 * wait a background op takes for its place in that line; 0 for anything else,
 * and on the interactive lane, which never queues behind background work.
 */
function rateLimitLine(op: Op, outage: { category: ProviderWaitReason; retryAfterMs?: number }, coolDownMs: number | undefined, rateLimit: string | undefined): number {
  if (waitKindOf(outage.category) !== "rateLimit") return 0;
  const asked = outage.retryAfterMs === undefined ? "no wait named" : `asked to wait ${Math.round(outage.retryAfterMs / 1000)}s`;
  logger.warn(`[${op.id}] ${op.model ?? "model"} rate-limited (${asked}): ${rateLimit ?? "no rate-limit headers"}`);
  noteRateLimited(op.model, coolDownMs, Date.now(), op.sessionId);
  return op.lane === "interactive" ? 0 : takePlaceInLine(op.model);
}

/**
 * The model call failed before the turn produced anything. When the provider
 * is briefly down or refusing with a rate limit, or the connection is down,
 * the turn ends asking the worker to park the op for the next wait; once those
 * waits are spent, the op fails with a readable reason. Undefined when this is
 * not an outage the ladder waits out: the caller's other recoveries apply.
 * Deciding a wait writes nothing, so a turn cancelled meanwhile is the
 * worker's to end.
 */
export function recoverProviderOutage(op: Op, error: unknown, activity: TurnActivity, random: () => number = Math.random): DriveTurnResult | undefined {
  const outage = providerOutageCategory(error, activity);
  if (!outage) return undefined;
  const failed = failedCallOf(error);
  const decision = planProviderWait(op, outage.category, outage.retryAfterMs, random);
  const lineWaitMs = rateLimitLine(op, outage, outage.retryAfterMs ?? (decision.kind === "wait" ? decision.plan.waitMs : undefined), failed.rateLimit);
  if (decision.kind === "wait") {
    const extra = Math.max(0, lineWaitMs - decision.plan.waitMs);
    const plan = extra > 0 ? { ...decision.plan, waitMs: lineWaitMs, waitedMs: decision.plan.waitedMs + extra } : decision.plan;
    return {
      terminalReason: null, toolCount: 0, messageCount: 0, cancelled: false,
      retryCode: failed.code ?? "provider_unavailable", retryMessage: failed.message, providerWait: plan,
    };
  }
  const reason = exhaustedReason(decision, failed.message, modelServerName(op));
  const words = wordsForPeople(op, failed);
  // The owner is shown their own words in place of the reason, so the hours go there too.
  if (waitKindOf(decision.reason) === "connection" && words.userMessage) {
    words.userMessage = `The connection stayed down for ${aboutHours(decision.waitedMs)}. ${words.userMessage}`;
  }
  emit(op.id, "error", { code: "adapter_error_exhausted", message: reason, retryable: false, ...words });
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

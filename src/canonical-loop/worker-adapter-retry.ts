import { decideRecovery } from "../ops/heartbeat.js";
import { readOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { emit, publishStreamChunk } from "./event-emitter.js";
import { persistOpKeepingSignals } from "./op-persist.js";
import { transitionOp } from "./state-machine.js";
import { recordTerminalOutcome } from "./turn-loop/record-outcome.js";
import type { ProviderWaitPlan } from "./turn-loop/provider-recovery-ladder.js";
import type { CanonicalLane } from "./types.js";
import { attemptRuntimeFailover } from "./runtime-failover.js";
import { createLogger } from "../logger.js";
import { TROUBLE_TO_OTHERS } from "./public/others-words.js";

const logger = createLogger("canonical-loop.worker-adapter-retry");

/**
 * Park the op after a retryable model-call failure and re-enter the scheduler
 * when its wait is over. `providerWait` (provider-recovery-ladder.ts) is a
 * provider briefly down: the ladder already chose and bounded the wait, so it
 * is parked for exactly that. Without it, the op's own retry policy decides.
 * Either way the opt-in runtime failover is asked first, and only it may
 * change the provider (never on the interactive lane: runtime-failover.ts).
 */
export async function handleAdapterRetry(op: Op, reportedCode: string, message = "", providerWait?: ProviderWaitPlan): Promise<"retrying" | "exhausted"> {
  const code = safeRetryCode(reportedCode);
  const failover = await attemptRuntimeFailover(op, code, message);
  if (failover.kind === "switched") {
    emit(op.id, "error", {
      code: "runtime_failover",
      message: `The unavailable runtime was replaced by ${failover.provider}/${failover.model}. Resuming from the durable checkpoint.`,
      retryable: true,
      othersMessage: TROUBLE_TO_OTHERS,
    });
    transitionOp(op, "queued", `runtime_failover:${code}`);
    const { scheduleQueuedRetry } = await import("./scheduler.js");
    scheduleQueuedRetry(op.id, op.lane as CanonicalLane, failover.delayMs);
    return "retrying";
  }
  if (providerWait) return parkForProvider(op, code, providerWait, failover.kind === "waiting" ? failover.delayMs : 0);
  // `committingCallsAlreadyMade` is false by CONSTRUCTION, not by assumption:
  // driveTurn only reports a retryCode when the failing turn streamed nothing,
  // finalized nothing and dispatched no tool call at all (the activity guard in
  // turn-loop/reported-adapter-recovery.ts), and the relaunch resumes at
  // `readLatestOpTurn + 1` (worker.ts), so no committed turn is ever replayed.
  // Earlier turns may well hold committed side effects — refusing the retry for
  // those would hard-fail a long op on a transient 429 without preventing any
  // double-mutate. Cross-provider replay is the case that IS unsafe, and
  // attemptRuntimeFailover above gates it on hasAmbiguousSideEffects.
  const decision = decideRecovery(op, {
    committingCallsAlreadyMade: false,
    reason: `adapter:${code}`,
  });
  const now = Date.now();
  op.lastFailureAt = new Date(now).toISOString();
  if (!decision.shouldRetry) {
    if (op.canonical) op.canonical.retryNotBefore = null;
    op.lastFailureReason = `adapter_retry_exhausted:${code}`;
    persistOpKeepingSignals(op);
    emit(op.id, "error", {
      code: "adapter_retry_exhausted",
      message: "The adapter remained unavailable after its bounded autonomous recovery attempts.",
      retryable: false,
      othersMessage: TROUBLE_TO_OTHERS,
    });
    recordTerminalOutcome(op, "aborted");
    transitionOp(op, "failed", "adapter_retry_exhausted", { learnedOutcome: "aborted" });
    return "exhausted";
  }
  op.attemptCount = (op.attemptCount ?? 0) + 1;
  if (!op.canonical) op.canonical = {};
  const waiting = failover.kind === "waiting";
  const delayMs = waiting ? Math.max(failover.delayMs, decision.nextDelayMs) : decision.nextDelayMs;
  op.canonical.retryNotBefore = new Date(now + delayMs).toISOString();
  op.lastFailureReason = waiting ? `runtime_failover_waiting:${code}` : `adapter_retry:${code}`;
  persistOpKeepingSignals(op);
  if (waiting) {
    emit(op.id, "error", {
      code: "runtime_failover_waiting",
      message: "No eligible configured runtime is currently available. Recovery remains bounded by the operation retry policy.",
      retryable: true,
      othersMessage: TROUBLE_TO_OTHERS,
    });
  }
  transitionOp(op, "queued", `${waiting ? "runtime_failover_waiting" : "adapter_retry"}:${code}`);
  const { scheduleQueuedRetry } = await import("./scheduler.js");
  scheduleQueuedRetry(op.id, op.lane as CanonicalLane, delayMs);
  return "retrying";
}

/** How often a parked op says again what it waits for. */
export const PROVIDER_WAIT_NOTICE_MS = 60_000;
const waitNotices = new Map<string, NodeJS.Timeout>();

function endWaitNotice(opId: string): void {
  clearInterval(waitNotices.get(opId));
  waitNotices.delete(opId);
}

/**
 * Say on the op's stream what it is parked for and for how much longer, read
 * from what the op durably carries: now, and again every
 * PROVIDER_WAIT_NOTICE_MS until the wait is over. The notice itself is not
 * kept, and a rate limit is waited for hours: said once, a chat opened (or a
 * page reloaded) during the wait showed a turn running with no word of why.
 */
function announceProviderWait(opId: string): void {
  endWaitNotice(opId);
  const say = (): boolean => {
    const canonical = readOp(opId)?.canonical;
    const wait = canonical?.providerWait;
    const until = Date.parse(canonical?.retryNotBefore ?? "");
    const waitMs = until - Date.now();
    if (!wait || canonical?.state !== "queued" || !(waitMs > 0)) return false;
    publishStreamChunk(opId, { providerRetry: { attempt: wait.attempt, of: wait.of, waitMs, retryAt: until, reason: wait.reason, durable: true } });
    return true;
  };
  if (!say()) return;
  const timer = setInterval(() => { if (!say()) endWaitNotice(opId); }, PROVIDER_WAIT_NOTICE_MS);
  timer.unref?.();
  waitNotices.set(opId, timer);
}

/**
 * One wait of a provider outage, a rate limit or a connection that is down: durable (retryNotBefore, and
 * the count the ladder resumes from after a restart), announced as a countdown
 * the chat shows, and woken by the scheduler. A Stop that landed meanwhile
 * wakes it at once so the worker can end it cancelled.
 */
async function parkForProvider(op: Op, code: string, plan: ProviderWaitPlan, failoverDelayMs: number): Promise<"retrying"> {
  const now = Date.now();
  const delayMs = Math.max(plan.waitMs, failoverDelayMs);
  if (!op.canonical) op.canonical = {};
  op.canonical.retryNotBefore = new Date(now + delayMs).toISOString();
  op.canonical.providerWait = { attempt: plan.attempt, of: plan.of, waitedMs: plan.waitedMs, reason: plan.reason };
  op.lastFailureAt = new Date(now).toISOString();
  op.lastFailureReason = `provider_wait:${code}`;
  persistOpKeepingSignals(op);
  transitionOp(op, "queued", `provider_wait:${code}`);
  logger.warn(`[${op.id}] ${plan.reason === "connection" ? "connection down" : "provider unavailable"} (${plan.reason}); waiting ${Math.round(delayMs / 1000)}s (wait ${plan.attempt}${plan.of > 0 ? ` of ${plan.of}` : ""})`);
  announceProviderWait(op.id);
  const { scheduleQueuedRetry } = await import("./scheduler.js");
  // A Stop that landed while the op was still running saw no queued op to
  // wake, and may not be on this in-memory copy: read it from disk, so a
  // cancel during the hand-off never sits out the whole wait.
  const cancelRequested = op.canonical.cancelRequestedAt || readOp(op.id)?.canonical?.cancelRequestedAt;
  scheduleQueuedRetry(op.id, op.lane as CanonicalLane, cancelRequested ? 0 : delayMs);
  return "retrying";
}

export function clearAdapterRetryState(op: Op): void {
  const ours = (reason: string | undefined) => !!reason
    && (reason.startsWith("adapter_retry:") || reason.startsWith("runtime_failover") || reason.startsWith("provider_wait:"));
  if (!op.canonical?.retryNotBefore && !op.canonical?.runtimeFailover && !op.canonical?.providerWait
    && !ours(op.lastFailureReason)) return;
  if (op.canonical) {
    op.canonical.retryNotBefore = null;
    op.canonical.runtimeFailover = undefined;
    op.canonical.providerWait = null;
  }
  if (ours(op.lastFailureReason)) op.lastFailureReason = undefined;
  persistOpKeepingSignals(op);
}

function safeRetryCode(code: string): string {
  return /^[a-z0-9_:-]{1,80}$/i.test(code) ? code.toLowerCase() : "adapter_unavailable";
}

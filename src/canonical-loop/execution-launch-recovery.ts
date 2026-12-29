import { decideRecovery } from "../ops/heartbeat.js";
import { readOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { emit } from "./event-emitter.js";
import { waitForLiveOwner } from "./execution-owner-wait.js";
import { LiveExecutionOwnerError } from "./process-execution-claim.js";
import { persistOpKeepingSignals } from "./op-persist.js";
import { transitionOp } from "./state-machine.js";
import { TROUBLE_TO_OTHERS } from "./public/others-words.js";

export type ExecutionLaunchRecovery =
  | { kind: "retry"; delayMs: number }
  | { kind: "terminal" }
  | { kind: "owned" };

/**
 * The worker this launch started did run the op, and the op is queued again
 * because of something after that: the user resumed it while the worker was
 * still exiting, or the worker parked it for its provider. Not a rejected
 * launch, so it spends no attempt, and it starts again now that the worker is
 * gone, or when the wait the worker left on it is over. A worker that died
 * holding the lease did not let go: that launch is counted.
 */
function tookOwnershipAndLetGo(op: Op, leaseGenerationAtLaunch: number): boolean {
  return !op.canonical?.leaseOwner && (op.canonical?.leaseGeneration ?? 0) > leaseGenerationAtLaunch;
}

/** Reconcile a backend rejection only when durable worker ownership never
 * began. Running and terminal operations belong to the canonical worker. */
export function recoverRejectedExecutionLaunch(
  opId: string,
  allowRetry = true,
  launchError: Error | null = null,
  leaseGenerationAtLaunch = Number.POSITIVE_INFINITY,
): ExecutionLaunchRecovery {
  const op = readOp(opId);
  if (!op || op.canonical?.state !== "queued") return { kind: "owned" };
  if (tookOwnershipAndLetGo(op, leaseGenerationAtLaunch)) {
    return { kind: "retry", delayMs: Math.max(0, Date.parse(op.canonical.retryNotBefore ?? "") - Date.now() || 0) };
  }
  if (launchError instanceof LiveExecutionOwnerError) {
    return { kind: "retry", delayMs: waitForLiveOwner(op, launchError) };
  }
  if (op.canonical.ownerWait) op.canonical.ownerWait = null;
  // `committingCallsAlreadyMade` is false because the guard above admits only
  // `queued` ops: no turn is in flight, and the relaunch resumes at
  // `readLatestOpTurn + 1` (worker.ts), so a re-queued op that already committed
  // side effects replays none of them.
  const decision = allowRetry ? decideRecovery(op, {
    committingCallsAlreadyMade: false,
    reason: "execution_launch",
  }) : { shouldRetry: false, reason: "adapter factory failed", nextDelayMs: 0 };
  op.lastFailureAt = new Date().toISOString();
  if (!decision.shouldRetry) {
    if (op.canonical) op.canonical.retryNotBefore = null;
    op.lastFailureReason = allowRetry ? "execution_launch_exhausted" : "adapter_factory_failed";
    persistOpKeepingSignals(op);
    emit(op.id, "error", {
      code: allowRetry ? "execution_launch_exhausted" : "adapter_factory_failed",
      message: "The execution worker could not take durable ownership.",
      retryable: false,
      othersMessage: TROUBLE_TO_OTHERS,
    });
    transitionOp(op, "failed", allowRetry ? "execution_launch_exhausted" : "adapter_factory_failed");
    return { kind: "terminal" };
  }
  op.attemptCount = (op.attemptCount ?? 0) + 1;
  if (!op.canonical) op.canonical = {};
  op.canonical.retryNotBefore = new Date(Date.now() + decision.nextDelayMs).toISOString();
  op.lastFailureReason = "execution_launch_retry";
  persistOpKeepingSignals(op);
  emit(op.id, "error", {
    code: "execution_launch_retry",
    message: "The execution worker did not take ownership. Retrying from the durable queue.",
    retryable: true,
    othersMessage: TROUBLE_TO_OTHERS,
  });
  return { kind: "retry", delayMs: decision.nextDelayMs };
}

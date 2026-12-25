/**
 * A worker's leased run: what it arms around the turn loop once it holds the
 * op's lease (cancel tracker, heartbeat, Ari scope, wall clock), and the one
 * place all of it is taken down again.
 *
 * Both halves are synchronous on purpose. The worker releases the lease in the
 * same synchronous run as the transition that ended the op, so a subscriber
 * that reacts to that transition (an opResume on `paused`) finds the lease free.
 */
import { readOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { ensureAriKernelScope, releaseAriKernelScope } from "../ari-kernel/index.js";
import type { Adapter } from "./adapter-contract.js";
import { startCancelTracker, type CancelTracker } from "./cancel-handler.js";
import { emit } from "./event-emitter.js";
import { releaseLease, type LeaseClaim } from "./lease.js";
import { transitionOp } from "./state-machine.js";
import { startHeartbeat, stopHeartbeat } from "./worker-heartbeat.js";
import { armWallClock, wallClockBudgetMs } from "./worker-wall-clock.js";

export interface LeasedRun {
  readonly op: Op;
  readonly workerId: string;
  readonly leaseClaim: LeaseClaim;
  /** Aborted by a cancel, a lost lease or the wall clock. */
  readonly gpuWait: AbortController;
  readonly tracker: CancelTracker;
  leaseLost: boolean;
  deadlineExceeded: boolean;
  /** The op's wall-clock budget, null when it has none. */
  wallClockMs: number | null;
  drivingSince: number;
  wallClockTimer: { clear(): void } | null;
  /** The reason the closing `lease_lost` event carries. */
  releaseReason: string;
}

/** Arm the run for a lease just acquired and move the op to `running`. */
export function openLeasedRun(op: Op, adapter: Adapter, workerId: string, leaseClaim: LeaseClaim): LeasedRun {
  // Refresh local op with the post-acquire columns (lease + workerId).
  const fresh = readOp(op.id);
  if (fresh) Object.assign(op, fresh);

  emit(op.id, "lease_acquired", { workerId });

  // Subscribe BEFORE transitioning to running so any cancel mid-stream
  // during turn 0 is caught by the bus subscription.
  const gpuWait = new AbortController();
  const tracker = startCancelTracker(op, adapter, () => gpuWait.abort());
  const run: LeasedRun = {
    op, workerId, leaseClaim, gpuWait, tracker,
    leaseLost: false,
    deadlineExceeded: false,
    wallClockMs: null,
    drivingSince: 0,
    wallClockTimer: null,
    releaseReason: "released",
  };

  // Heartbeat: extend the lease periodically. Failure policy (transient
  // contention tolerated, stolen claim fatal) lives in worker-heartbeat.ts;
  // on a genuine loss, abort the adapter and let the turn-loop bail without
  // committing the partial turn.
  startHeartbeat(op.id, workerId, leaseClaim, () => {
    run.leaseLost = true;
    gpuWait.abort();
    void adapter.abort().catch(() => undefined);
  });

  // Operation boundary: each canonical op owns independent ARI run-state while
  // all scopes append to the same process-owned audit chain.
  try { ensureAriKernelScope(op.id); } catch { /* the evaluate path still fail-closes */ }

  if (op.canonical?.ownerWait) op.canonical.ownerWait = null;
  transitionOp(op, "running", "leased");
  // Wall clock on EVERY lane, from the op's own budget (worker-wall-clock.ts):
  // it is the one brake on a livelock the cycle detector cannot see.
  run.wallClockMs = wallClockBudgetMs(op);
  run.drivingSince = Date.now();
  if (run.wallClockMs !== null) {
    run.wallClockTimer = armWallClock(adapter, run.wallClockMs, () => {
      run.deadlineExceeded = true;
      gpuWait.abort();
    }, { opId: op.id, drivingSince: run.drivingSince });
  }
  return run;
}

/** Take down what openLeasedRun armed and release the lease if it is still ours. */
export function closeLeasedRun(run: LeasedRun): void {
  const { op, workerId } = run;
  stopHeartbeat(workerId);
  run.wallClockTimer?.clear();
  run.tracker.off();
  const release = releaseLease(op.id, run.leaseClaim);
  if (release.ok) {
    emit(op.id, "lease_lost", { workerId, reason: run.releaseReason });
    releaseAriKernelScope(op.id);
  }
  // !stillOwner means recovery has taken the lease and already emitted
  // `lease_lost { reason: "expired" }`. Don't double-emit.
}

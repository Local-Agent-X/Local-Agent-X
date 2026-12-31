/**
 * In-process canonical-loop worker.
 *
 * One worker leases one op (via lease.ts), transitions it `queued` →
 * `running`, drives the turn_loop until terminal, and releases the lease.
 *
 * Lease lifecycle (Issue 08):
 *   - acquire on entry; abort if another worker holds a fresh lease.
 *   - heartbeat every `heartbeatIntervalMs` while driving turns.
 *   - release on exit IF we still own it (else recovery already emitted
 *     `lease_lost`; we don't double-emit).
 *
 * Resume protocol (PRD §11):
 *   - Starting `turnIdx` is derived from `readLatestOpTurn(opId).turnIdx + 1`,
 *     the source of truth — never from the denormalized
 *     `currentTurnIdx` cache (which can be stale after a crash before the
 *     post-commit op write landed).
 */
import { randomUUID } from "node:crypto";
import { readOp, writeOp, withOpLock } from "../ops/op-store.js";
import { transitionOp, isTerminalCanonicalState } from "./state-machine.js";
import { driveTurn } from "./turn-loop.js";
import { seedInitialUserMessage } from "./initial-prompt.js";
import {
  finalizeCancel,
  applyPreLeaseCancel,
  applyBoundaryCancel,
} from "./cancel-handler.js";
import { acquireLease } from "./lease.js";
export { _pauseHeartbeat } from "./worker-heartbeat.js";
import { readLatestOpTurn } from "./store.js";
import { applySuspension } from "./worker-suspension.js";
import type { Op } from "../ops/types.js";
import type { Adapter } from "./adapter-contract.js";
import { clearAdapterRetryState, handleAdapterRetry } from "./worker-adapter-retry.js";
import { reconcileLatestTurnCommit } from "./checkpoint.js";
import { evaluateCheckpointStop } from "./checkpoint-stop.js";
import { evaluatePerTurnStop } from "./work-check-in.js";
import { finishOnWallClock, wallClockSpentMs } from "./worker-wall-clock.js";
import { openLeasedRun, closeLeasedRun, type LeasedRun } from "./worker-leased-run.js";
import { recordCheckpoint } from "./worker-checkpoint.js";
import { closeThrownRun, noteFinalizeFailure } from "./worker-thrown-run.js";

// Fallback turn cap when the op carries no (or an invalid) iteration budget.
// The real cap is the op budget the entry runner stamped — see maxTurns below;
// this only guards a budget-less op against a runaway script.
const DEFAULT_MAX_TURNS = 64;

export interface WorkerHandle {
  workerId: string;
  done: Promise<void>;
}

export function runWorker(op: Op, adapter: Adapter): WorkerHandle {
  const workerId = `w-${randomUUID().slice(0, 8)}`;
  const done = drive(op, adapter, workerId);
  return { workerId, done };
}

function workerIterationCadence(op: Op): number {
  const budget = op.contextPack?.budget?.maxIterations;
  return typeof budget === "number" && Number.isFinite(budget) && budget > 0 ? budget : DEFAULT_MAX_TURNS;
}

/** Clear the pause signal and pause the op. */
function pauseAtTurnBoundary(op: Op): void {
  // Clear the pause signal atomically (OP-9): another process's opCancel
  // can land between the worker's reread and this write. Re-read INSIDE the
  // per-op lock and keep every column from disk except the one we clear,
  // so a concurrent cancel/redirect written by another server is not
  // reverted by our stale in-memory op.
  withOpLock(op.id, () => {
    const fresh = readOp(op.id);
    if (fresh?.canonical) op.canonical = fresh.canonical;
    if (!op.canonical) op.canonical = {};
    op.canonical.pauseRequestedAt = null;
    writeOp(op);
  });
  transitionOp(op, "paused", "pause_at_turn_boundary");
}

/** Apply a turn commit an earlier worker left half-published; true when that
 *  commit had already ended the op. */
function reconciledToTerminal(run: LeasedRun): boolean {
  const { op } = run;
  if (!reconcileLatestTurnCommit(op.id, run.leaseClaim)) return false;
  const reconciled = readOp(op.id);
  if (reconciled) Object.assign(op, reconciled);
  if (!op.canonical?.state || !isTerminalCanonicalState(op.canonical.state)) return false;
  run.releaseReason = "committed_turn_reconciled";
  return true;
}

function endOnWallClock(run: LeasedRun, maxTurns: number, completedTurns: number): void {
  run.releaseReason = finishOnWallClock({
    op: run.op, wallClockMs: run.wallClockMs!, elapsedMs: Date.now() - run.drivingSince, maxTurns, completedTurns,
  });
}

/** At a turn boundary: end the op when its wall clock is spent. */
function endedOnSpentWallClock(run: LeasedRun, adapter: Adapter, maxTurns: number, completedTurns: number): boolean {
  if (run.wallClockMs === null || run.deadlineExceeded) return false;
  if (wallClockSpentMs(run.op.id, run.drivingSince) < run.wallClockMs) return false;
  run.deadlineExceeded = true;
  void adapter.abort(new Error("deadline-exceeded")).catch(() => undefined);
  endOnWallClock(run, maxTurns, completedTurns);
  return true;
}

async function drive(op: Op, adapter: Adapter, workerId: string): Promise<void> {
  // Pre-lease cancel: an opCancel that landed before the scheduler pumped
  // routes the op directly queued → cancelled with no lease and no running.
  if (applyPreLeaseCancel(op)) return;

  const acquisition = acquireLease(op.id, workerId);
  if (!acquisition.ok) {
    // Another worker holds a fresh lease. Recovery / scheduler logic
    // should have prevented this, but bail safely if not.
    if (acquisition.reason === "lock_unavailable" || acquisition.reason === "persistence_failed") {
      const { scheduleQueuedRetry } = await import("./scheduler.js");
      scheduleQueuedRetry(op.id, op.lane, 50);
    }
    return;
  }
  const leaseClaim = acquisition.claim;
  const run = openLeasedRun(op, adapter, workerId, leaseClaim);
  const { gpuWait, tracker } = run;

  // Seed the initial user op_message before the first driveTurn so the
  let activeTurnIdx: number | null = null;
  try {
    if (reconciledToTerminal(run)) return;
    seedInitialUserMessage(op);
    // PRD §11 resume protocol: starting turn idx comes from disk, not
    // the in-memory cache. Survives a worker that committed a turn
    // but died before persisting the denormalized currentTurnIdx.
    const latest = readLatestOpTurn(op.id);
    let turnIdx = (latest?.turnIdx ?? -1) + 1;
    // Honor the iteration budget the entry runner stamped (chat-runner /
    // agent-runner both set contextPack.budget.maxIterations). A worker asked
    // to cap at N must stop at N — not silently run to the fixed floor. Fall
    // back to DEFAULT_MAX_TURNS only when the budget is missing or nonsensical.
    const maxTurns = workerIterationCadence(op);
    let count = 0;
    for (;;) {
      activeTurnIdx = turnIdx;
      // Wall clock, read off the clock SYNCHRONOUSLY at the turn boundary.
      // The armed timer is only the mid-turn preempt and can NOT be the
      // enforcement: a turn whose every await settles as a microtask starves
      // every setTimeout in the process — see worker-wall-clock.ts.
      if (endedOnSpentWallClock(run, adapter, maxTurns, turnIdx)) break;
      if (count >= maxTurns) {
        // maxIterations is a checkpoint CADENCE for every lane, including
        // interactive. Whether the op ends here is decided by the spend
        // ceiling, not by an arbitrary turn count — see checkpoint-stop.ts.
        // A run with nothing new is found per turn, below.
        const stop = evaluateCheckpointStop(op);
        recordCheckpoint(run, maxTurns, turnIdx, stop);
        if (stop.stop) break;
        // Continuing: keep the same worker, lease, wall-clock timer,
        // cancellation tracker and adapter registrations; only reset the
        // cadence counter.
        count = 0;
      }
      count++;
      const r = await driveTurn(op, adapter, turnIdx, {
        leaseClaim,
        gpuWaitSignal: gpuWait.signal,
        isCancelled: () => tracker.cancelled || run.leaseLost || run.deadlineExceeded,
      });

      if (run.leaseLost) {
        // Recovery has already emitted `lease_lost` and possibly
        // re-leased the op. Bail without writing anything more.
        run.releaseReason = "lease_lost";
        break;
      }

      // Mid-turn cancel: signal handler already transitioned running →
      // cancelling and started adapter.abort(). Finalize awaits abort and
      // closes out cancelling → cancelled. Partial turn is discarded.
      if (tracker.cancelled) {
        await finalizeCancel(op, tracker);
        run.releaseReason = "cancelled";
        break;
      }

      if (run.deadlineExceeded) {
        // Now that the turn wall is gone this is the backstop a user who walked
        // away actually hits: interactive ends `failed / deadline_exceeded`,
        // every other lane ends the way a checkpoint stop does (partial).
        endOnWallClock(run, maxTurns, turnIdx);
        break;
      }

      if (r.retryCode) {
        const outcome = await handleAdapterRetry(op, r.retryCode, r.retryMessage, r.providerWait);
        run.releaseReason = outcome === "retrying"
          ? (op.lastFailureReason?.startsWith("runtime_failover") ? op.lastFailureReason : `adapter_retry:${r.retryCode}`)
          : "adapter_retry_exhausted";
        break;
      }
      clearAdapterRetryState(op);

      if (r.middlewareDirective?.kind === "suspend") {
        const how = applySuspension(op, r.middlewareDirective.reason, r.middlewareDirective.message);
        run.releaseReason = how === "ended" ? "suspended_ended" : "suspended";
        break;
      }

      // Resume-gate lives upstream in decideTurnOutcome (turn-loop/decide-outcome.ts),
      // the ONLY place still `running` and session-bound: a mid-turn user inject or a
      // middleware nudge that must extend the conversation keeps terminalReason=null
      // there, so a non-null terminalReason here means the op is truly finished. A
      // worker-side re-check is provably dead — commitTurn already fired the
      // succeeded/failed transition, whose state_changed synchronously released the
      // op from its session, so getSessionForOp would return undefined (CL-5).
      if (r.terminalReason !== null) {
        break;
      }

      // Token-budget ceiling. Dormant unless a budget stamps a finite positive
      // maxTokens (nothing sets it today — the entry runners leave it 0). Mirrors
      // the max_turns floor above: read the op's cumulative tokens across every
      // persisted op_turn — driveTurn's commitTurn already inserted this turn's
      // row (synchronous writeFileSync) before returning, so the sum includes the
      // turn that just finished and the meter/enforcement never lags a turn — and
      // if the total meets/exceeds the cap, finalize the SAME way (error + aborted
      // outcome + running → failed + break).
      //
      // Placed AFTER the leaseLost / cancelled / natural-terminal checks, not
      // before them like the instruction's rough line, because at those earlier
      // points the op is NOT safely `running`: on leaseLost recovery owns the op
      // (writing failed here would clobber its re-lease), and on a natural-terminal
      // turn commitTurn already transitioned the op to succeeded/failed, so a
      // running → failed here would throw IllegalTransitionError. At this line the
      // op is provably still `running` and mid-loop, so the transition is legal.
      // The token ceiling, then the brakes on a run that is going nowhere:
      // nothing new for too long, or a worker whose tree has not changed
      // across its last check-ins (work-check-in.ts lists them in order).
      const tokenStop = await evaluatePerTurnStop(op, turnIdx, r.waited);
      if (tokenStop.stop) {
        // The SAME terminal the cadence branch above takes, not a failure: the
        // op spent what it was given, which for a multi-turn op is an ordinary
        // way to end. Ending `failed`/`aborted` threw away every turn already
        // paid for and told every reporting surface the work was worthless.
        // turnIdx is this turn's index, and this turn is committed.
        recordCheckpoint(run, maxTurns, turnIdx + 1, tokenStop);
        break;
      }

      // Turn-boundary signal check (PRD §13 precedence: cancel > pause >
      // redirect). Re-read the op from disk to pick up any signal columns
      // the public control API may have written while this turn was
      // running.
      const reread = readOp(op.id);
      const cancelRequested = reread?.canonical?.cancelRequestedAt;
      const pauseRequested = reread?.canonical?.pauseRequestedAt;

      if (cancelRequested) {
        await applyBoundaryCancel(op, adapter);
        run.releaseReason = "cancelled";
        break;
      }

      if (pauseRequested) {
        pauseAtTurnBoundary(op);
        run.releaseReason = "paused";
        break;
      }
      turnIdx++;
    }
  } catch (e) {
    if (closeThrownRun(run, e, activeTurnIdx) === "cancel_pending") {
      try {
        await finalizeCancel(op, tracker);
      } catch (finalizeErr) {
        noteFinalizeFailure(run, finalizeErr);
      }
    }
  } finally {
    closeLeasedRun(run);
  }
}

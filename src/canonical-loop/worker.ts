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
import { emit } from "./event-emitter.js";
import { transitionOp, isTerminalCanonicalState, IllegalTransitionError } from "./state-machine.js";
import { driveTurn } from "./turn-loop.js";
import { recordTerminalOutcome } from "./turn-loop/record-outcome.js";
import { seedInitialUserMessage } from "./initial-prompt.js";
import {
  startCancelTracker,
  finalizeCancel,
  applyPreLeaseCancel,
  applyBoundaryCancel,
  type CancelTracker,
} from "./cancel-handler.js";
import { acquireLease, releaseLease } from "./lease.js";
import { startHeartbeat, stopHeartbeat } from "./worker-heartbeat.js";
export { _pauseHeartbeat } from "./worker-heartbeat.js";
import { readLatestOpTurn, readOpTurn } from "./store.js";
import { applySuspension } from "./worker-suspension.js";
import { ensureAriKernelScope, releaseAriKernelScope } from "../ari-kernel/index.js";
import type { Op } from "../ops/types.js";
import type { Adapter } from "./adapter-contract.js";
import { clearAdapterRetryState, handleAdapterRetry } from "./worker-adapter-retry.js";
import { reconcileLatestTurnCommit, TurnCommitFenceError } from "./checkpoint.js";
import { evaluateCheckpointStop } from "./checkpoint-stop.js";
import { evaluatePerTurnStop } from "./work-check-in.js";
import { armWallClock, finishOnWallClock, wallClockBudgetMs, wallClockSpentMs } from "./worker-wall-clock.js";
import { createLogger } from "../logger.js";

const logger = createLogger("canonical-loop.worker");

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
  // Refresh local op with the post-acquire columns (lease + workerId).
  const fresh = readOp(op.id);
  if (fresh) Object.assign(op, fresh);

  emit(op.id, "lease_acquired", { workerId });

  // Subscribe BEFORE transitioning to running so any cancel mid-stream
  // during turn 0 is caught by the bus subscription.
  const gpuWait = new AbortController();
  const tracker: CancelTracker = startCancelTracker(op, adapter, () => gpuWait.abort());
  let leaseLost = false;
  let deadlineExceeded = false;
  let wallClockTimer: { clear(): void } | null = null;

  // Heartbeat: extend the lease periodically. Failure policy (transient
  // contention tolerated, stolen claim fatal) lives in worker-heartbeat.ts;
  // on a genuine loss, abort the adapter and let the turn-loop bail without
  // committing the partial turn.
  startHeartbeat(op.id, workerId, leaseClaim, () => {
    leaseLost = true;
    gpuWait.abort();
    void adapter.abort().catch(() => undefined);
  });

  // Operation boundary: each canonical op owns independent ARI run-state while
  // all scopes append to the same process-owned audit chain.
  try { ensureAriKernelScope(op.id); } catch { /* the evaluate path still fail-closes */ }

  transitionOp(op, "running", "leased");
  // Wall clock on EVERY lane, from the op's own budget (worker-wall-clock.ts):
  // it is the one brake on a livelock the cycle detector cannot see.
  const wallClockMs = wallClockBudgetMs(op);
  const drivingSince = Date.now();
  if (wallClockMs !== null) {
    wallClockTimer = armWallClock(adapter, wallClockMs, () => {
      deadlineExceeded = true;
      gpuWait.abort();
    }, { opId: op.id, drivingSince });
  }

  // Seed the initial user op_message before the first driveTurn so the
  let releaseReason = "released";
  let activeTurnIdx: number | null = null;
  try {
    if (reconcileLatestTurnCommit(op.id, leaseClaim)) {
      const reconciled = readOp(op.id);
      if (reconciled) Object.assign(op, reconciled);
      if (op.canonical?.state && isTerminalCanonicalState(op.canonical.state)) {
        releaseReason = "committed_turn_reconciled";
        return;
      }
    }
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
      if (wallClockMs !== null && !deadlineExceeded && wallClockSpentMs(op.id, drivingSince) >= wallClockMs) {
        deadlineExceeded = true;
        void adapter.abort(new Error("deadline-exceeded")).catch(() => undefined);
        releaseReason = finishOnWallClock({
          op, wallClockMs, elapsedMs: Date.now() - drivingSince, maxTurns, completedTurns: turnIdx,
        });
        break;
      }
      if (count >= maxTurns) {
        // maxIterations is a checkpoint CADENCE for every lane, including
        // interactive. Whether the op ends here is decided by real stop
        // conditions (no new evidence / spend ceiling), not by an arbitrary
        // turn count — see checkpoint-stop.ts.
        const stop = evaluateCheckpointStop(op);
        emit(op.id, "iteration_checkpoint", {
          maxTurns,
          completedTurns: turnIdx,
          continuing: !stop.stop,
          ...(stop.reason ? { stopReason: stop.reason, stopDetail: stop.detail } : {}),
        });
        if (stop.stop) {
          releaseReason = "iteration_checkpoint";
          recordTerminalOutcome(op, "partial");
          transitionOp(op, "succeeded", "iteration_checkpoint", { learnedOutcome: "partial" });
          break;
        }
        // Continuing: keep the same worker, lease, wall-clock timer,
        // cancellation tracker and adapter registrations; only reset the
        // cadence counter.
        count = 0;
      }
      count++;
      const r = await driveTurn(op, adapter, turnIdx, {
        leaseClaim,
        gpuWaitSignal: gpuWait.signal,
        isCancelled: () => tracker.cancelled || leaseLost || deadlineExceeded,
      });

      if (leaseLost) {
        // Recovery has already emitted `lease_lost` and possibly
        // re-leased the op. Bail without writing anything more.
        releaseReason = "lease_lost";
        break;
      }

      // Mid-turn cancel: signal handler already transitioned running →
      // cancelling and started adapter.abort(). Finalize awaits abort and
      // closes out cancelling → cancelled. Partial turn is discarded.
      if (tracker.cancelled) {
        await finalizeCancel(op, tracker);
        releaseReason = "cancelled";
        break;
      }

      if (deadlineExceeded) {
        // Now that the turn wall is gone this is the backstop a user who walked
        // away actually hits: interactive ends `failed / deadline_exceeded`,
        // every other lane ends the way a checkpoint stop does (partial).
        releaseReason = finishOnWallClock({
          op, wallClockMs: wallClockMs!, elapsedMs: Date.now() - drivingSince, maxTurns, completedTurns: turnIdx,
        });
        break;
      }

      if (r.retryCode) {
        const outcome = await handleAdapterRetry(op, r.retryCode, r.retryMessage, r.providerWait);
        releaseReason = outcome === "retrying"
          ? (op.lastFailureReason?.startsWith("runtime_failover") ? op.lastFailureReason : `adapter_retry:${r.retryCode}`)
          : "adapter_retry_exhausted";
        break;
      }
      clearAdapterRetryState(op);

      if (r.middlewareDirective?.kind === "suspend") {
        const how = applySuspension(op, r.middlewareDirective.reason, r.middlewareDirective.message);
        releaseReason = how === "ended" ? "suspended_ended" : "suspended";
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
      // The token ceiling, then the work check-in: a worker whose tree has
      // not changed across its last check-ins is stuck (work-check-in.ts).
      const tokenStop = await evaluatePerTurnStop(op, turnIdx);
      if (tokenStop.stop) {
        // The SAME terminal the cadence branch above takes, not a failure: the
        // op spent what it was given, which for a multi-turn op is an ordinary
        // way to end. Ending `failed`/`aborted` threw away every turn already
        // paid for and told every reporting surface the work was worthless.
        emit(op.id, "iteration_checkpoint", {
          maxTurns,
          completedTurns: turnIdx,
          continuing: false,
          stopReason: tokenStop.reason,
          stopDetail: tokenStop.detail,
        });
        releaseReason = "iteration_checkpoint";
        recordTerminalOutcome(op, "partial");
        transitionOp(op, "succeeded", "iteration_checkpoint", { learnedOutcome: "partial" });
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
        releaseReason = "cancelled";
        break;
      }

      if (pauseRequested) {
        // Clear the pause signal atomically (OP-9): another process's opCancel
        // can land between the reread above and this write. Re-read INSIDE the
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
        releaseReason = "paused";
        break;
      }
      turnIdx++;
    }
  } catch (e) {
    if (e instanceof TurnCommitFenceError || leaseLost) {
      releaseReason = "lease_lost";
      return;
    }
    if (activeTurnIdx !== null && readOpTurn(op.id, activeTurnIdx)) {
      releaseReason = "published_turn_projection_incomplete";
      return;
    }
    releaseReason = `exception:${(e as Error).message}`;
    emit(op.id, "error", {
      code: "worker_exception",
      message: (e as Error).message,
      retryable: false,
    });
    // This catch used to emit the error and fall straight through to the
    // finally's lease release — leaving the op stuck non-terminal with the
    // lease nulled out. Finalize it here to a terminal state so recovery/UI
    // observe a real end instead of a permanent wedge (the chat event pump
    // waits for a terminal `state_changed` that never comes; the spinner never
    // clears). Triggers: disk-full during commitTurn, the fail-closed
    // unresolvable-model throw in middlewares/host.ts, a tool that throws
    // mid-dispatch, or a cancel that landed mid-turn just before a throw.
    //
    // Choose the terminal target by the state AT THE THROW:
    //   - `cancelling`: a cancel signal already moved running → cancelling
    //     (cancel-handler.ts), so running → failed is ILLEGAL — cancelling →
    //     cancelled is the only legal exit. Finalize the SAME way the
    //     non-throwing cancel branch above does (finalizeCancel: await abort,
    //     clear the signal, cancelling → cancelled). Without this the guarded
    //     running → failed below throws IllegalTransitionError, gets swallowed,
    //     and the op wedges `cancelling` + no-lease. finalizeCancel records no
    //     outcome — matching the normal cancel path, which never enters the
    //     completion ledger.
    //   - any other non-terminal state (`running`): record the forced outcome
    //     and transition → failed, mirroring the MAX_TURNS floor above.
    // recovery.ts still closes the class as a backstop (recoverStaleOp now
    // reclaims a non-terminal, no-lease orphan), but finalizing here means the
    // live chat path never has to wait for the boot sweep.
    //
    // Guard the transition and keep any failure from escaping this catch — an
    // escape would unwind past the finally's lease release and re-orphan the op.
    const stateAtThrow = op.canonical?.state;
    if (stateAtThrow && !isTerminalCanonicalState(stateAtThrow)) {
      try {
        if (stateAtThrow === "cancelling") {
          await finalizeCancel(op, tracker);
        } else {
          recordTerminalOutcome(op, "aborted");
          transitionOp(op, "failed", "worker_exception", { learnedOutcome: "aborted" });
        }
      } catch (finalizeErr) {
        // IllegalTransitionError = the op raced to terminal between the guard
        // read and the write (the benign no-op cancel-handler / recovery
        // already rely on). Anything else (e.g. a disk write failure) is
        // recorded rather than silently dropped — but never re-thrown, and
        // never as a second `error` event: the chat path attributes the turn
        // to the LAST error event it drains (canonical-run.ts "last error
        // wins"), so emitting `worker_finalize_failed` here overwrote the
        // original exception the user actually hit. First error wins — the
        // `worker_exception` emit above stays the op's terminal error; the
        // finalize failure lands in the log and on the lease_lost reason
        // (free-form; soak-metrics only matches the exact reason "expired").
        if (!(finalizeErr instanceof IllegalTransitionError)) {
          logger.error(
            `finalize failed for op ${op.id} after ${releaseReason}: ${(finalizeErr as Error).message}`,
          );
          releaseReason = `${releaseReason}; finalize_failed:${(finalizeErr as Error).message}`;
        }
      }
    }
  } finally {
    stopHeartbeat(workerId);
    wallClockTimer?.clear();
    tracker.off();
    const release = releaseLease(op.id, leaseClaim);
    if (release.ok) {
      emit(op.id, "lease_lost", { workerId, reason: releaseReason });
      releaseAriKernelScope(op.id);
    }
    // !stillOwner means recovery has taken the lease and already emitted
    // `lease_lost { reason: "expired" }`. Don't double-emit.
  }
}

/**
 * How the worker closes a run whose turn loop threw: the lease is left to
 * recovery, or the exception is reported and the op reaches a terminal state.
 *
 * closeThrownRun is synchronous so that failing the op and releasing the lease
 * stay in one synchronous run. A pending cancel is the one close that has to be
 * awaited, so it is handed back to the worker.
 */
import { emit } from "./event-emitter.js";
import { transitionOp, isTerminalCanonicalState, IllegalTransitionError } from "./state-machine.js";
import { recordTerminalOutcome } from "./turn-loop/record-outcome.js";
import { TurnCommitFenceError } from "./checkpoint.js";
import { readOpTurn } from "./store.js";
import type { LeasedRun } from "./worker-leased-run.js";
import { createLogger } from "../logger.js";
import { TROUBLE_TO_OTHERS } from "./public/others-words.js";

const logger = createLogger("canonical-loop.worker");

/** `cancel_pending`: the op is `cancelling`, and the caller awaits finalizeCancel. */
export function closeThrownRun(run: LeasedRun, thrown: unknown, activeTurnIdx: number | null): "closed" | "cancel_pending" {
  const { op } = run;
  if (thrown instanceof TurnCommitFenceError || run.leaseLost) {
    run.releaseReason = "lease_lost";
    return "closed";
  }
  if (activeTurnIdx !== null && readOpTurn(op.id, activeTurnIdx)) {
    run.releaseReason = "published_turn_projection_incomplete";
    return "closed";
  }
  run.releaseReason = `exception:${(thrown as Error).message}`;
  emit(op.id, "error", {
    code: "worker_exception",
    message: (thrown as Error).message,
    retryable: false,
    othersMessage: TROUBLE_TO_OTHERS,
  });
  // The worker's catch used to emit the error and fall straight through to the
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
  //     worker's non-throwing cancel branch does (finalizeCancel: await abort,
  //     clear the signal, cancelling → cancelled). Without this the guarded
  //     running → failed below throws IllegalTransitionError, gets swallowed,
  //     and the op wedges `cancelling` + no-lease. finalizeCancel records no
  //     outcome — matching the normal cancel path, which never enters the
  //     completion ledger.
  //   - any other non-terminal state (`running`): record the forced outcome
  //     and transition → failed, mirroring the worker's MAX_TURNS floor.
  // recovery.ts still closes the class as a backstop (recoverStaleOp now
  // reclaims a non-terminal, no-lease orphan), but finalizing here means the
  // live chat path never has to wait for the boot sweep.
  //
  // Guard the transition and keep any failure from escaping — an
  // escape would unwind past the finally's lease release and re-orphan the op.
  const stateAtThrow = op.canonical?.state;
  if (!stateAtThrow || isTerminalCanonicalState(stateAtThrow)) return "closed";
  if (stateAtThrow === "cancelling") return "cancel_pending";
  try {
    recordTerminalOutcome(op, "aborted");
    transitionOp(op, "failed", "worker_exception", { learnedOutcome: "aborted" });
  } catch (finalizeErr) {
    noteFinalizeFailure(run, finalizeErr);
  }
  return "closed";
}

/** Account for a finalize that failed too: failing the op, or the awaited cancel. */
export function noteFinalizeFailure(run: LeasedRun, finalizeErr: unknown): void {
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
      `finalize failed for op ${run.op.id} after ${run.releaseReason}: ${(finalizeErr as Error).message}`,
    );
    run.releaseReason = `${run.releaseReason}; finalize_failed:${(finalizeErr as Error).message}`;
  }
}

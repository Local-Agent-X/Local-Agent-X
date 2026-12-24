/**
 * How the worker records an iteration checkpoint, and ends the op when it stops
 * at one. Whether it stops is decided in checkpoint-stop.ts and work-check-in.ts.
 */
import type { CheckpointStopDecision } from "./checkpoint-stop.js";
import { emit } from "./event-emitter.js";
import { transitionOp } from "./state-machine.js";
import { recordTerminalOutcome } from "./turn-loop/record-outcome.js";
import type { LeasedRun } from "./worker-leased-run.js";

/** Emit the checkpoint; on a stop, end the op as partial. Synchronous: the
 *  worker releases the lease in the same synchronous run as the transition. */
export function recordCheckpoint(run: LeasedRun, maxTurns: number, completedTurns: number, stop: CheckpointStopDecision): void {
  const { op } = run;
  emit(op.id, "iteration_checkpoint", {
    maxTurns,
    completedTurns,
    continuing: !stop.stop,
    ...(stop.reason ? { stopReason: stop.reason, stopDetail: stop.detail } : {}),
  });
  if (!stop.stop) return;
  // Set before the calls that can throw, so the lease is released with this
  // reason even when the worker's catch cannot replace it.
  run.releaseReason = "iteration_checkpoint";
  recordTerminalOutcome(op, "partial");
  transitionOp(op, "succeeded", "iteration_checkpoint", { learnedOutcome: "partial" });
}

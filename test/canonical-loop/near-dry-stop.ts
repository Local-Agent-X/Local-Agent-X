/**
 * Bring an op close to its dry stop before its worker starts, so a test about
 * what a stopped op looks like does not drive 80 real turns to get one (eleven
 * seconds a test on a dev box). It goes through the functions production uses:
 * the op has already seen `result`, and has spent all but `stepsLeft` of its
 * dry steps. The worker then stops it for real on the `stepsLeft`th step that
 * returns `result` again.
 *
 * The full 80 steps under a real worker are driven once, in
 * test/worker-honors-iteration-budget.test.ts.
 */
import { createLoopState, noteToolResults, type LoopState } from "../../src/agent-guards/index.js";
import { DRY_STRETCHES, DRY_STRETCH_STEPS, evaluateDryStop } from "../../src/canonical-loop/checkpoint-stop.js";
import { getMiddlewareState } from "../../src/canonical-loop/middlewares/state.js";
import type { Op } from "../../src/ops/types.js";

export const DRY_STEPS = DRY_STRETCH_STEPS * DRY_STRETCHES;

export function bringNearDryStop(op: Op, result: unknown, stepsLeft: number): void {
  const loop = getMiddlewareState<LoopState>(op.id, "loop-detection", createLoopState);
  noteToolResults([{ name: "search", arguments: "{}" }], loop, [{ content: JSON.stringify(result), status: "ok" }]);
  // The first check sees the new result; the rest are dry.
  for (let i = 0; i <= DRY_STEPS - stepsLeft; i++) evaluateDryStop(op, false);
}

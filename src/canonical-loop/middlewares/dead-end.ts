/**
 * Dead-end detector — 3 empty tool results in a row → nudge a re-plan.
 * Canonical-loop port of src/agent-loop/middlewares/dead-end.ts.
 *
 * Runs on ALL lanes including interactive chat. It only ever returns a
 * nudge (never an abort), so — like loop-detection — it's safe on
 * interactive: a weak model spinning on empty searches in normal chat is
 * exactly where the "stop, pick a different tool" hint is most useful.
 */
import { type CanonicalMiddleware } from "./types.js";
import { getMiddlewareState } from "./state.js";
import {
  checkDeadEnd,
  createDeadEndState,
  type DeadEndState,
} from "../../agent-guards/index.js";

export const deadEndMiddleware: CanonicalMiddleware = {
  name: "dead-end",

  afterToolExecution(ctx) {
    const state = getMiddlewareState<DeadEndState>(
      ctx.op.id,
      "dead-end",
      createDeadEndState,
    );
    for (const tr of ctx.toolResults) {
      const d = checkDeadEnd(tr.toolName, tr.content, state);
      if (d.nudge) {
        return { kind: "nudge", next: "carry-on", message: d.nudge, reason: "dead-end" };
      }
    }
    return { kind: "continue" };
  },
};

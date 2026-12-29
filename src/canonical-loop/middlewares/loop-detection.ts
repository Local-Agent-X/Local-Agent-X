/**
 * Tool-loop detector — checkToolLoops with model-tier-aware thresholds.
 * Canonical-loop port of src/agent-loop/middlewares/loop-detection.ts.
 *
 * Fires in afterModelCall so it sees this turn's tool calls before dispatch.
 * State is per-op so the lastToolKey / sameToolCount carry across turns.
 *
 * Lane policy. Interactive runs nudge-only: a runaway spin must be broken,
 * but a legitimate repeated call the user wants must never have its turn
 * hard-killed; the guard's own NUDGE_CEILING ends a turn that ignores six
 * nudges. Worker lanes (build / background / ide) never abort from the guard:
 * every abort path is deferred and the worker is offered an autonomous
 * strategy pivot instead — bounded by the pivot ceiling in strategy-pivot.ts,
 * which ends the op once all four strategies have been offered against a
 * detected CYCLE with no novel result since the first. Exact-repeat and
 * no-progress pivots (a poll, a 429 retry) are offered but never counted.
 * Before that ceiling the only brake on a stuck worker was the wall clock.
 */
import { type CanonicalMiddleware, type CanonicalMiddlewareResult, type CanonicalLoopContext } from "./types.js";
import { getMiddlewareState } from "./state.js";
import {
  checkToolLoops,
  staleRepeatCalls,
  noteToolResults,
  createLoopState,
  type LoopState,
} from "../../agent-guards/index.js";
import {
  createPivotCeilingState,
  notePivotEvidence,
  PIVOT_CEILING_KEY,
  restorePersistedPivot,
  workerStrategyPivot,
  type AutonomousPivotPattern,
  type PivotCeilingState,
  type PivotOrigin,
} from "./strategy-pivot.js";

import { createKnownResultState, noteKnownResultRepeats, type KnownResultState } from "../../agent-guards/known-result-repeat.js";
import { isCommittingTool, isLedgerTool } from "../../committing-tool-check.js";
import { withoutEvidenceJson } from "../../memory/evidence-args.js";
import { hasCapability } from "../../tool-registry.js";
import { noteTurnForRepeatBrake } from "../worker-budget.js";

const KNOWN_RESULT_KEY = "known-result-repeat";
/** The nudge's reason when a read-only call returned what it returned before. */
export const KNOWN_RESULT_REASON = "known-result-repeat";

/** The calls as every guard here compares them: a save quoting other words is the
 *  same call (memory/evidence-args.ts). */
function toLoopCalls(toolCalls: { tool: string; args: unknown }[]): { name: string; arguments: string }[] {
  return toolCalls.map(tc => ({
    name: tc.tool,
    arguments: withoutEvidenceJson(tc.tool, typeof tc.args === "string" ? tc.args : JSON.stringify(tc.args ?? null)),
  }));
}

/** Take the pending pivot off the guard state; returns who armed it. */
function consumePivot(state: LoopState): PivotOrigin {
  const origin: PivotOrigin = { fromCycle: state.pendingPivotFromCycle };
  state.pendingStrategyPivot = null;
  state.pendingPivotFromCycle = false;
  state.identicalResultRepeats = 0;
  state.iterationsSinceProgress = 0;
  for (const name of state.toolNameCounts.keys()) state.toolNameCounts.set(name, 0);
  return origin;
}

function ceilingFor(ctx: CanonicalLoopContext): PivotCeilingState {
  return getMiddlewareState<PivotCeilingState>(ctx.op.id, PIVOT_CEILING_KEY, createPivotCeilingState);
}

/** The worker's next strategy, or the ceiling abort — one pivot per turn. */
function offerPivot(ctx: CanonicalLoopContext, pattern: AutonomousPivotPattern, origin: PivotOrigin): CanonicalMiddlewareResult {
  return workerStrategyPivot(ctx, ceilingFor(ctx), pattern, origin);
}
/** mutation-repeat is detected pre-dispatch by the middleware itself, never by the cycle detector. */
const NOT_CYCLE: PivotOrigin = { fromCycle: false };

/** The nudge's reason when some calls of a batch were held back and the rest ran. */
export const REPEAT_WITHHELD_REASON = "repeat-withheld";

/**
 * Take the stale repeats (agent-guards stale-repeat.ts) out of the batch, so
 * the rest of it runs. Returns what to tell the worker, or null when the batch
 * has none. A batch used to be dropped whole for one repeat in it, and the
 * worker was told only that its calls "may or may not have run": it re-sent
 * the batch, which then was a repeat, and lost it again (Shop Helper,
 * 2026-11-28, fourteen file writes four times over).
 */
function withholdStaleRepeats(ctx: CanonicalLoopContext, stale: readonly number[]): string | null {
  if (stale.length === 0) return null;
  const held = stale.map(i => ctx.toolCalls[i].tool);
  for (const i of [...stale].reverse()) ctx.toolCalls.splice(i, 1);
  return `LOOP GUARD: ${held.length} of your calls ${held.length === 1 ? "was" : "were"} not run (${held.join(", ")}): the exact call had already `
    + "succeeded and nothing has changed since, so running it again would change nothing. Its earlier result stands; do not send it again. "
    + "Your other calls in this step ran normally and their results are above.";
}

export const loopDetectionMiddleware: CanonicalMiddleware = {
  name: "loop-detection",

  beforeTurn(ctx) {
    if (ctx.op.lane === "interactive") return { kind: "continue" };
    const state = getMiddlewareState<LoopState>(ctx.op.id, "loop-detection", createLoopState);
    if (restorePersistedPivot(ctx)) {
      consumePivot(state);
      return { kind: "continue" };
    }
    const pattern = state.pendingStrategyPivot;
    if (!pattern) return { kind: "continue" };
    return offerPivot(ctx, pattern, consumePivot(state));
  },

  async afterModelCall(ctx) {
    if (ctx.toolCalls.length === 0) return { kind: "continue" };
    const { loopGuardTier } = await import("../../model-tiers.js");
    const modelTier = loopGuardTier(ctx.model);
    const state = getMiddlewareState<LoopState>(ctx.op.id, "loop-detection", createLoopState);
    const stale = ctx.op.lane !== "interactive" ? staleRepeatCalls(toLoopCalls(ctx.toolCalls), state) : [];
    // Every call is a repeat: nothing to run, and the worker needs another way.
    if (stale.length > 0 && stale.length === ctx.toolCalls.length) {
      const pivot = offerPivot(ctx, "mutation-repeat", NOT_CYCLE);
      ctx.toolCalls.length = 0;
      return pivot.kind === "nudge" ? { ...pivot, skipToolDispatch: true } : pivot;
    }
    const heldNote = withholdStaleRepeats(ctx, stale);
    const loopCalls = toLoopCalls(ctx.toolCalls);
    const nudgeOnly = ctx.op.lane === "interactive";
    const r = checkToolLoops(loopCalls, state, {
      modelTier,
      nudgeOnly,
      deferWorkerPivot: !nudgeOnly,
    });
    if (r.abort) {
      ctx.onEvent?.({ type: "stream", delta: r.nudge || "" });
      return { kind: "abort", reason: "loop-detection", message: r.nudge || undefined };
    }
    if (r.nudge) {
      return heldNote
        ? { kind: "nudge", next: "either", message: `${heldNote}\n\n${r.nudge}`, reason: REPEAT_WITHHELD_REASON }
        : { kind: "nudge", next: "either", message: r.nudge, reason: "loop-detection" };
    }
    // A deferred cycle (the multi-turn circle exact-repeat cannot see) arms a
    // pivot in checkToolLoops; offer it now, before this turn's tools run —
    // the post-dispatch path below would drop it on a write turn, because a
    // fresh mutation target clears the pending pivot as "progress". This is
    // the one site whose pivots advance the ceiling: `pendingPivotFromCycle`
    // is set by the cycle detector inside the checkToolLoops call above and
    // consumed by consumePivot right here, in the same afterModelCall. The
    // resets in agent-guards noteToolResults run after this and never observe
    // it true; beforeTurn and afterToolExecution only ever consume `false`.
    if (!nudgeOnly && state.pendingStrategyPivot && !heldNote) {
      const pattern = state.pendingStrategyPivot;
      return offerPivot(ctx, pattern, consumePivot(state));
    }
    return heldNote ? { kind: "nudge", next: "carry-on", message: heldNote, reason: REPEAT_WITHHELD_REASON } : { kind: "continue" };
  },

  // Record this turn's results so exact-repeat can distinguish a stuck spin
  // (same call, same result) from legitimate repetition (same call, changing
  // result — user-requested batches, polling, progressing retries).
  async afterToolExecution(ctx) {
    if (ctx.toolCalls.length === 0) return { kind: "continue" };
    const state = getMiddlewareState<LoopState>(ctx.op.id, "loop-detection", createLoopState);
    const { loopGuardTier } = await import("../../model-tiers.js");
    const observation = noteToolResults(toLoopCalls(ctx.toolCalls), state, ctx.toolResults, {
      modelTier: loopGuardTier(ctx.model),
      armWorkerPivot: ctx.op.lane !== "interactive",
    });
    const known = noteKnownResultRepeats(
      getMiddlewareState<KnownResultState>(ctx.op.id, KNOWN_RESULT_KEY, createKnownResultState),
      toLoopCalls(ctx.toolCalls), ctx.toolResults, ctx.turnIdx,
      // Writes are stale-repeat's and the step list repeats by design. Shell
      // stays in: a check re-run with the same output (Codex's tsc, three
      // times on flag-removal-v2) is exactly the repeat to name. Status polls
      // and shell commands that are waiting are left out inside the guard.
      (call) => isLedgerTool(call.name) || (isCommittingTool(call.name) && !hasCapability(call.name, "shell")),
    );
    // Every lane, interactive included: the message is information, never a
    // block. It is charged to no budget: this middleware is self-bounded in
    // turn-loop/nudge-budget.ts, and the guard bounds itself (each call named
    // once, MAX_MESSAGES per op), so it cannot crowd out the evidence guards.
    const knownNudge: CanonicalMiddlewareResult = known
      ? { kind: "nudge", next: "either", message: known, reason: KNOWN_RESULT_REASON }
      : { kind: "continue" };
    if (ctx.op.lane === "interactive") return knownNudge;
    // The worker's repeat brake (worker-budget.ts) reads this turn at the
    // worker's per-turn stop.
    noteTurnForRepeatBrake(ctx.op.id, toLoopCalls(ctx.toolCalls), ctx.toolResults);
    const ceiling = ceilingFor(ctx);
    notePivotEvidence(ceiling, observation.novel);
    if (observation.pendingPivot && ceiling.lastPivotTurn !== ctx.turnIdx) {
      const pattern = observation.pendingPivot;
      return workerStrategyPivot(ctx, ceiling, pattern, consumePivot(state));
    }
    return knownNudge;
  },
};

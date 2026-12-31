/**
 * Budget ladder — a self-assessment when a long op stops producing anything
 * new, and an honest stop when it stays that way.
 *
 * The gap this fills: the iteration budget was a wall, not a decision point.
 * An op ran to `maxIterations` and only THEN reported a checkpoint — a real
 * 160-turn chat op spent ~110 of those turns re-running one procedure and
 * re-asserting a fact it had already proven, and nothing asked it to step back
 * until the budget was gone. Every loop detector in agent-guards keys on the
 * SHAPE of tool calls; this one keys on the passage of budget with nothing to
 * show for it, so it still fires on a stuck run whose shape is irregular
 * enough to slip past all of them.
 *
 * At each RUNG (25/50/75% of maxIterations, in every checkpoint stretch of
 * maxIterations steps: a budget of 160 is checked at 40, 80, 120, then 200,
 * 240, 280 and so on) the ladder reads the dry count the dry stop keeps
 * (checkpoint-stop.ts drySoFar): steps in a row with nothing new, steps spent
 * waiting on other work left out. A rung is dry when a quarter of the budget
 * (the distance between rungs) has gone by in such steps that no earlier rung
 * already spoke about:
 *
 *   - Not dry, or the first rung: nothing is said. A run that is learning,
 *     building or waiting is not interrupted. Every rung used to announce
 *     "you are N% through this task's iteration budget", and a productive run
 *     read that as a deadline: four of the five recorded code runs that
 *     reached step 120 ended within five steps of the 75% message
 *     (2026-11-12), though no cap was near.
 *   - Dry: one self-assessment — the goal, what changed, the next falsifiable
 *     test, whether the user is needed — the questions a senior engineer asks
 *     when a task is running long.
 *   - Dry a second time with nothing new in between: the op has spent half its
 *     budget without learning or building one new thing, and is told to stop
 *     and ask rather than spend the rest. The dry stop ends the op after 80
 *     dry steps, so this is heard only on a budget under 160.
 *
 * A stretch that is part waiting and part dry work is judged on the dry work
 * alone, and what is there carries over: 25 dry steps, any number of waits,
 * then 15 more are 40 dry steps, at the next rung after them. Judging the
 * share of a span instead would let one odd step among 39 polls tell an op
 * that is waiting for a build to stop. Waiting itself never makes a rung dry,
 * nor does it clear what came before it; only something new does.
 *
 * The rung runs BEFORE its turn's model call, so that turn's calls are not
 * known: it judges the turns already committed. The rung at turn 80 sees turns
 * 0 to 79.
 */
import { type CanonicalMiddleware } from "./types.js";
import { getMiddlewareState } from "./state.js";
import { drySoFar } from "../checkpoint-stop.js";

/** Fractions of the iteration budget at which progress is checked. */
const RUNGS = [0.25, 0.5, 0.75];

/** Below this budget the ladder is noise — a 12-iteration verification op does
 *  not need three self-assessments. */
const MIN_BUDGET_FOR_LADDER = 40;

interface LadderState {
  /** The checkpoint stretch `fired` is about. */
  stretch: number;
  /** Rung fractions already fired in this stretch, so a rung never repeats on
   *  a retried turn. */
  fired: Set<number>;
  /** The op's progress count at the previous rung, or null before the first. */
  lastProgressTotal: number | null;
  /** Dry steps a rung has already spoken about since the last new result. */
  judgedDrySteps: number;
  /** Dry rungs since the last new result, or since the op was told to stop. */
  dryRungs: number;
}

const LADDER_KEY = "budget-ladder";

function createLadderState(): LadderState {
  return { stretch: 0, fired: new Set(), lastProgressTotal: null, judgedDrySteps: 0, dryRungs: 0 };
}

function assessmentNudge(): string {
  return [
    `SYSTEM: this task has run a long stretch that produced nothing new — no new result and no new file. Before continuing, answer these to yourself in one short paragraph:`,
    `  1. What is the goal, stated as the user would state it?`,
    `  2. What has actually changed over that stretch — evidence, not activity?`,
    `  3. What is the next test that could prove you wrong, rather than another confirmation of what you already believe?`,
    `  4. Is there anything you cannot determine from here that only the user can supply?`,
    `If the honest answer to 2 is "nothing", change approach or tell the user where you are. Do not repeat the last stretch.`,
  ].join("\n");
}

function dryStopNudge(): string {
  return [
    `SYSTEM: two checkpoints in a row have passed with no new information — you have spent a large share of this task's budget without learning anything you did not already know.`,
    `Stop here and report honestly: what you established, what you could not determine and why, and what you would need from the user to get further.`,
    `Asking a question you cannot answer yourself is a complete outcome. Continuing to re-verify what you have already proven is not.`,
  ].join("\n");
}

export const budgetLadderMiddleware: CanonicalMiddleware = {
  name: "budget-ladder",

  beforeTurn(ctx) {
    const maxIterations = ctx.op.contextPack?.budget?.maxIterations;
    if (typeof maxIterations !== "number" || maxIterations < MIN_BUDGET_FOR_LADDER) {
      return { kind: "continue" };
    }

    const state = getMiddlewareState<LadderState>(ctx.op.id, LADDER_KEY, createLadderState);
    // turnIdx counts over the whole op; the rungs are places in one stretch.
    const stretch = Math.floor(ctx.turnIdx / maxIterations);
    if (stretch !== state.stretch) {
      state.stretch = stretch;
      state.fired.clear();
    }
    const step = ctx.turnIdx - stretch * maxIterations;
    // Every rung this turn has reached counts as fired at once: an op resumed
    // past several is checked once, not once per rung on the turns after.
    let reached = false;
    for (const fraction of RUNGS) {
      if (state.fired.has(fraction) || step < Math.floor(maxIterations * fraction)) continue;
      reached = true;
      state.fired.add(fraction);
    }
    if (!reached) return { kind: "continue" };

    const { lastProgressTotal, drySteps } = drySoFar(ctx.op.id);
    const first = state.lastProgressTotal === null;
    if (lastProgressTotal !== state.lastProgressTotal) {
      state.lastProgressTotal = lastProgressTotal;
      state.judgedDrySteps = 0;
      state.dryRungs = 0;
    }
    const rungSpacing = Math.floor(maxIterations * RUNGS[0]);
    if (first || drySteps - state.judgedDrySteps < rungSpacing) return { kind: "continue" };
    state.judgedDrySteps = drySteps;
    state.dryRungs++;
    if (state.dryRungs >= 2) {
      state.dryRungs = 0; // one stop per two dry rungs, not one per turn after
      return { kind: "nudge", next: "finish", message: dryStopNudge(), reason: "budget-ladder-dry" };
    }
    return { kind: "nudge", next: "either", message: assessmentNudge(), reason: "budget-ladder" };
  },
};

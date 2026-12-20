/**
 * The worker's budget: no fixed call allowance, two brakes for the shapes the
 * progress rules let through.
 *
 * A spawned agent's turns come in chunks (budget.maxIterations is a cadence),
 * and the next chunk is granted whenever the last one made progress: a new
 * result or a new file written (checkpoint-stop.ts, dry checkpoints), and for
 * a worker that edits files, bytes changed on disk (work-check-in.ts). A
 * worker that is getting somewhere is never stopped for its count of calls,
 * because a fixed allowance ends finished-looking work half done.
 *
 * What those rules let through:
 *
 *   - REPEATED CALL. The same call, same arguments, same result, turn after
 *     turn. On a worker lane the loop guard only offers a strategy pivot for
 *     it and never counts it (a poll or a 429 retry repeats legitimately, but
 *     its result changes), so a worker that ignored the pivot ran until two
 *     dry checkpoints: hundreds of calls. The result has to match byte for
 *     byte, so a poll whose output moves, or an update_plan advance whose
 *     result names the next step, never counts.
 *   - TURN BACKSTOP. However much progress it reports, a worker stops after
 *     WORKER_TURN_BACKSTOP model calls. Each call re-sends the conversation,
 *     so the last hundred calls of a 300-call run cost more than the first
 *     two hundred; past it the work is better continued by a follow-up that
 *     starts from what was done.
 *
 * Both end the op the way every checkpoint stop does: `succeeded`, read as
 * PARTIAL, its turns, transcript and files kept, so a follow-up continues it
 * (describeCheckpointStop names what to do). Nothing done is lost.
 */
import { createHash } from "node:crypto";
import { getMiddlewareState } from "./middlewares/state.js";
import type { CheckpointStopDecision } from "./checkpoint-stop.js";
import type { Op } from "../ops/types.js";

/** Identical turns in a row (call, arguments and result) that stop a worker.
 *  The loop guard offers its pivot at the third; this is one turn past it. */
export const REPEAT_BRAKE_TURNS = 4;

/** Model calls after which a worker stops, progress or not. */
export const WORKER_TURN_BACKSTOP = 300;

const REPEAT_KEY = "worker-repeat-brake";

interface RepeatState {
  key: string | null;
  resultSig: string | null;
  run: number;
  firstTool: string | null;
}

const CONTINUE: CheckpointStopDecision = { stop: false, reason: null, detail: null };

function createRepeatState(): RepeatState {
  return { key: null, resultSig: null, run: 0, firstTool: null };
}

/** Record one turn's calls and results. Called after dispatch, worker lanes only. */
export function noteTurnForRepeatBrake(
  opId: string,
  calls: ReadonlyArray<{ name: string; arguments: string }>,
  results: ReadonlyArray<{ content: string; status?: string }>,
): void {
  const state = getMiddlewareState<RepeatState>(opId, REPEAT_KEY, createRepeatState);
  if (calls.length === 0) return;
  const key = calls.map((c) => `${c.name}:${c.arguments}`).join("|");
  const hash = createHash("sha1");
  for (const r of results) hash.update(`${r.status ?? ""}\u0000${r.content}\u0001`);
  const resultSig = hash.digest("hex");
  if (key === state.key && resultSig === state.resultSig) state.run++;
  else {
    state.key = key;
    state.resultSig = resultSig;
    state.run = 1;
    state.firstTool = calls[0]?.name ?? null;
  }
}

/** Stop a worker that repeated one call with one result REPEAT_BRAKE_TURNS times. */
export function evaluateRepeatBrake(op: Op): CheckpointStopDecision {
  if (op.lane === "interactive") return CONTINUE;
  const state = getMiddlewareState<RepeatState>(op.id, REPEAT_KEY, createRepeatState);
  if (state.run < REPEAT_BRAKE_TURNS) return CONTINUE;
  return {
    stop: true,
    reason: "repeated-call",
    detail: `${state.firstTool ?? "a tool"} was called ${state.run} turns in a row with the same arguments and got the same result`,
  };
}

/** Stop a worker at WORKER_TURN_BACKSTOP model calls. */
export function evaluateTurnBackstop(op: Op, completedTurns: number): CheckpointStopDecision {
  if (op.lane === "interactive" || completedTurns < WORKER_TURN_BACKSTOP) return CONTINUE;
  return {
    stop: true,
    reason: "turn-backstop",
    detail: `${completedTurns} model calls, the most one worker run makes; continue with a follow-up that starts from what is done`,
  };
}

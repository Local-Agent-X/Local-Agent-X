/**
 * The run's stop predicates: whether an op that is not finished should stop or
 * keep going. evaluateCheckpointStop is asked at each iteration checkpoint;
 * evaluateDryStop and evaluateTokenCeiling after every step (work-check-in.ts
 * evaluatePerTurnStop is the one call that asks them).
 *
 * Why this exists. `budget.maxIterations` used to mean two different things
 * depending on the lane: a hard wall for `interactive` and a mere cadence for
 * everything else. Neither was a real answer to "should this stop?". The wall
 * ended a chat at an arbitrary turn count that says nothing about whether the
 * work was finished or whether the op was stuck — a user who walked away came
 * back to an unfinished task with no explanation. The cadence gave unattended
 * lanes no brake at all.
 *
 * So maxIterations is a CADENCE for every lane, and termination is decided
 * here by exactly two conditions that mean something:
 *
 *   (a) DRY STRETCHES — DRY_STRETCHES stretches of DRY_STRETCH_STEPS steps in a
 *       row that made no progress, whatever the op's own cadence is. It was
 *       judged at checkpoints until 2026-12-30, so an op with a cadence of 160
 *       that had stopped producing anything ran up to three more cadences
 *       first (one recorded run spent its last 419 steps that way). The stop
 *       reason is still `dry-checkpoints`: stored records and every reader
 *       know it by that name. A step spent waiting on other work is not
 *       counted (worker-wall-clock.ts stepWaited).
 *       Evidence is loop-detection's `progressTotal`, a MONOTONIC count fed by
 *       TWO sources: volatility-normalized distinct results (loop-progress.ts
 *       rememberNovelResult) and distinct mutation TARGETS (loop-detection
 *       noteToolResults). The second source exists because committing results
 *       are excluded from the novelty set on purpose — a write's "ok" text is
 *       not information — so an op that wrote a new file every turn had a
 *       counter that never moved and was stopped as "nothing new" with nine
 *       fresh files on disk. Rewriting one target with new bytes still counts
 *       as nothing: that IS the livelock shape. It is deliberately NOT
 *       `seenResultSigs.size` — that Set is a 256-entry FIFO whose size
 *       saturates, so a size comparison read every long, productive op as
 *       permanently dry past its 256th result and killed it mid-work while
 *       telling the user "nothing new turned up".
 *       That FIFO also means a spin wider than its memory re-mints each
 *       result as novel after its eviction and never reads dry here, so the
 *       memory is NOVELTY_MEMORY (8192), wider than any livelock's lap: a
 *       worker has no clock unless its caller names one (owner decision,
 *       2026-12-14), and this rule, the cycle detector and the work check-in
 *       (work-check-in.ts) are what find it stuck. A clock a caller names
 *       still binds on every lane (worker-wall-clock.ts). A wall-clock stop is
 *       recorded as the third `CheckpointStopReason` below; it is decided in
 *       the worker against elapsed time, not here.
 *   (b) SPEND CEILING — real per-call API spend has reached the configured
 *       daily or session budget (ON by default: $75 / $15, config-schema.ts).
 *       Judged on THIS op's credential source, never a process global: a
 *       flat-rate subscription's marginal cost for another turn is zero, so a
 *       USD ceiling must never stop that user — and with concurrent sessions
 *       the "last resolved" source belongs to whichever op resolved last, not
 *       to this one. The ledger itself already books oauth/local records as
 *       shadow cost (cost-tracker `isBillableSource`), so the short-circuit
 *       here is a second guard, not the only one.
 *
 * What is NOT here, and why: the loop-detection nudge ceiling. In the
 * interactive lane loop-detection hard-aborts the turn itself the moment
 * `nudgeCount > NUDGE_CEILING` (agent-guards/loop-detection.ts emitNudge),
 * and in every other lane the middleware passes deferWorkerPivot, which skips
 * every path that would call emitNudge (middlewares/loop-detection.ts) — so no
 * checkpoint can ever observe a count past the ceiling. A stop condition that
 * cannot fire is not shipped.
 *
 * The dry count lives in the per-op middleware registry (not a private Map) so
 * the existing op-terminal hook in event-emitter.ts clears it — no new leak.
 */
import { getMiddlewareState } from "./middlewares/state.js";
import { createLoopState, type LoopState } from "../agent-guards/loop-detection.js";
import { getRuntimeConfig } from "../config.js";
import { getSessionBillableCost, getTodayBillableCost, isBillableSource } from "../cost-tracker.js";
import { readCanonicalEvents } from "./store.js";
import { aggregateOpUsage } from "./op-usage.js";
import { describeParkedCalls, parkedCallsOf } from "./parked-calls.js";
import type { Op } from "../ops/types.js";
import type { CanonicalEvent } from "./types.js";

/** `wall-clock` is written by worker-wall-clock.ts, not by the predicate
 *  below — it is the one stop decided against elapsed time rather than at a
 *  reached checkpoint. It rides the SAME record so every partial reader
 *  renders it unchanged. */
export type CheckpointStopReason = "dry-checkpoints" | "spend-ceiling" | "wall-clock" | "token-ceiling" | "no-change-on-disk" | "repeated-call" | "turn-backstop";

// ── Reading a stop back ────────────────────────────────────────────────────
//
// The worker records a stop in exactly one place: its `iteration_checkpoint`
// event with `continuing: false` (worker.ts), emitted just before the op is
// ended `succeeded / iteration_checkpoint`. That event is the source of truth
// for "did this op finish, or did it stop mid-work?" — there is deliberately
// no second flag on the op row. Every surface that reports a terminal op goes
// through resolveTerminalOpStatus below, which reads it and renders `partial`
// with describeCheckpointStop:
//   - await-op.ts → OpResult (op_wait, op_status, op_submit, op_submit_batch)
//   - session-bridge-observer.ts → bg_op_completed / worker_done, the pending
//     notification the chat agent drains, the spoken line, the idle nudge
//   - broker-transport/phone-projection.ts → the durable `notification` item
//     a phone rebuilds from on every phone_projection_subscribe (it mapped
//     succeeded → "completed" with the worker's last text for a week too)
// Nothing enforces this list mechanically: a NEW terminal-reporting surface
// that maps `succeeded` straight to "completed" reintroduces the bug (the
// observer did exactly that for a week). Call the resolver; render the line.

export interface CheckpointStopFacts {
  /** Turns the op had completed when it stopped, when the event carried it. */
  completedTurns: number | null;
  reason: CheckpointStopReason | null;
  detail: string | null;
}

const STOP_REASONS: ReadonlySet<string> = new Set<CheckpointStopReason>(["dry-checkpoints", "spend-ceiling", "wall-clock", "token-ceiling", "no-change-on-disk", "repeated-call", "turn-backstop"]);

/** The stop recorded in an op's event log, or null when its latest checkpoint
 *  (if any) continued. A stop is always the LAST checkpoint the op reached. */
export function checkpointStopFromEvents(events: readonly CanonicalEvent[]): CheckpointStopFacts | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type !== "iteration_checkpoint") continue;
    const b = event.body ?? {};
    if (b.continuing !== false) return null;
    const reason = typeof b.stopReason === "string" && STOP_REASONS.has(b.stopReason)
      ? (b.stopReason as CheckpointStopReason)
      : null;
    return {
      completedTurns: typeof b.completedTurns === "number" ? b.completedTurns : null,
      reason,
      detail: typeof b.stopDetail === "string" ? b.stopDetail : null,
    };
  }
  return null;
}

export function readCheckpointStop(opId: string): CheckpointStopFacts | null {
  return checkpointStopFromEvents(readCanonicalEvents(opId));
}

/**
 * The line a parent sees for a checkpoint-stopped child. Opens with the
 * literal PARTIAL marker so it cannot be mistaken for a finished result, then
 * says what to do: a `succeeded` op is terminal and cannot be resumed
 * (opResume is for `paused` only), so continuing means a follow-up op that
 * names the finished part. op_wait and op_status both show exactly this.
 */
export function describeCheckpointStop(opId: string, facts: CheckpointStopFacts): string {
  const turns = facts.completedTurns !== null ? ` after ${facts.completedTurns} turns` : "";
  const reason = `${facts.reason ?? "iteration-checkpoint"}${facts.detail ? `: ${facts.detail}` : ""}`;
  return `PARTIAL — child op ${opId} stopped at a checkpoint${turns} (reason: ${reason}); its work is saved but the task is NOT finished. To continue it, submit a follow-up op (op_submit_async) whose task states what this op already did (not_what_to_redo), or report the partial result to the user.`;
}

/** Terminal status every reporting surface renders for an op. `partial` is a
 *  `succeeded` op whose own record says it is not done: it stopped mid-work at
 *  a checkpoint, or calls it made were held for the user's yes and never ran. */
export type TerminalOpStatus = "completed" | "partial" | "failed" | "cancelled";

export interface TerminalOpResolution {
  status: TerminalOpStatus;
  /** The stop record when the op stopped at a checkpoint, else null. */
  stop: CheckpointStopFacts | null;
  /** The tools of its parked calls, one per call (parked-calls.ts), for a
   *  `partial` op that ended on its own; empty otherwise. */
  parked: readonly string[];
  /** The PARTIAL line (describeCheckpointStop, describeParkedCalls) when status is `partial`, else null. */
  partialSummary: string | null;
}

/**
 * The ONE mapping from an op's terminal state to the status a parent, card,
 * notification or phone shows. `state` is the canonical state (or the legacy
 * `completed` row status); anything that is not a known terminal state reads
 * as `failed`, never as a finished result.
 */
export function resolveTerminalOpStatus(opId: string, state: string): TerminalOpResolution {
  const stop = state === "succeeded" ? readCheckpointStop(opId) : null;
  if (stop) return { status: "partial", stop, parked: [], partialSummary: describeCheckpointStop(opId, stop) };
  const parked = state === "succeeded" ? parkedCallsOf(opId) : [];
  if (parked.length > 0) return { status: "partial", stop: null, parked, partialSummary: describeParkedCalls(opId, parked) };
  const status: TerminalOpStatus = state === "succeeded" || state === "completed"
    ? "completed"
    : state === "cancelled" ? "cancelled" : "failed";
  return { status, stop: null, parked: [], partialSummary: null };
}

export interface CheckpointStopDecision {
  /** True when the op must terminate at this checkpoint. */
  stop: boolean;
  /** Machine-readable cause, null when continuing. */
  reason: CheckpointStopReason | null;
  /** One-line human explanation, null when continuing. */
  detail: string | null;
}

const CONTINUE: CheckpointStopDecision = { stop: false, reason: null, detail: null };

const LOOP_KEY = "loop-detection";
const DRY_KEY = "dry-stretch";

/**
 * How long a run may go without anything new: DRY_STRETCHES stretches of
 * DRY_STRETCH_STEPS steps, 80 steps in a row.
 *
 * Measured over the 128 stored runs of 60 or more steps (2026-12-30): in every
 * run that went on to finish, the longest stretch with nothing new was 26
 * steps, so 80 is three times the worst healthy case.
 *
 * This does NOT catch a run that keeps producing trivially new results (the
 * runs that prompted the measurement never went more than 5 steps without
 * one). That is deliberate: no fact separates such a run from healthy work,
 * and a guess would stop healthy work.
 */
export const DRY_STRETCH_STEPS = 40;
export const DRY_STRETCHES = 2;

interface DryState {
  /** progressTotal after the last step. */
  lastProgressTotal: number;
  /** Steps in a row with nothing new, waiting steps left out. */
  drySteps: number;
}

function dryState(opId: string): DryState {
  return getMiddlewareState<DryState>(opId, DRY_KEY, () => ({ lastProgressTotal: 0, drySteps: 0 }));
}

/**
 * The dry count as of the last COMMITTED step, for whoever else asks whether
 * the op is getting anywhere (middlewares/budget-ladder.ts), so "dry" and
 * "waiting" mean one thing. Before turn N runs, it covers turns 0 to N-1.
 */
export function drySoFar(opId: string): Readonly<DryState> {
  return dryState(opId);
}

/**
 * Whether the op has gone DRY_STRETCHES stretches with nothing new.
 *
 * MUTATES the per-op count, so it must be called exactly once per step.
 * `waited`: the step waited on other work, where an unchanged answer is what
 * waiting looks like. It neither counts nor starts the count again.
 */
export function evaluateDryStop(op: Op, waited: boolean): CheckpointStopDecision {
  const { progressTotal } = getMiddlewareState<LoopState>(op.id, LOOP_KEY, createLoopState);
  const state = dryState(op.id);
  if (progressTotal !== state.lastProgressTotal) state.drySteps = 0;
  else if (!waited) state.drySteps++;
  state.lastProgressTotal = progressTotal;

  if (state.drySteps < DRY_STRETCH_STEPS * DRY_STRETCHES) return CONTINUE;
  return {
    stop: true,
    reason: "dry-checkpoints",
    detail: `${state.drySteps} steps in a row learned nothing new (${progressTotal} distinct results or targets over the whole op)`,
  };
}

/**
 * The op's own cumulative-token ceiling, as a STOP rather than a failure.
 *
 * Deliberately separate from evaluateCheckpointStop, which is asked only at a
 * checkpoint. This one is pure, and the worker calls it after EVERY turn — a
 * token ceiling reached on turn 7 of a 12-turn cadence must not run five more
 * turns before anyone notices.
 *
 * It lives here, beside the other reasons, because it is the same decision they
 * are: the op has spent what it was given and should stop. It used to be a hard
 * failure in worker.ts — error, learnedOutcome "aborted", running → failed —
 * which discarded every turn the op had already paid for. Live case
 * 2026-09-22: a verification pass spent 85,419 of its 80,000 tokens over eight
 * turns and reported `failed` with nothing, and because a failed verification
 * is deliberately quiet, the spend bought silence.
 *
 * Note the meter is cumulative per turn, so a multi-turn op's cost grows with
 * the square of its turn count — each turn re-sends the transcript and is
 * billed for it. Reaching this ceiling is therefore ORDINARY for a long op, not
 * exceptional, which is the other half of why failure was the wrong shape.
 */
export function evaluateTokenCeiling(op: Op): CheckpointStopDecision {
  const maxTokens = op.contextPack?.budget?.maxTokens;
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) return CONTINUE;
  const usage = aggregateOpUsage(op.id);
  const totalTokens = usage.usageInputTokens + usage.usageOutputTokens;
  if (totalTokens < maxTokens) return CONTINUE;
  return {
    stop: true,
    reason: "token-ceiling",
    detail: `this op's token budget is spent (${totalTokens} of ${maxTokens})`,
  };
}

/** Decide whether the op stops at this checkpoint: the spend ceiling, (b) above. */
export function evaluateCheckpointStop(op: Op): CheckpointStopDecision {
  // Read live so a Settings change applies mid-op.
  const cfg = getRuntimeConfig();
  const dailyBudgetUsd = cfg.dailyBudgetUsd ?? 0;
  const sessionBudgetUsd = cfg.sessionBudgetUsd ?? 0;
  if (dailyBudgetUsd <= 0 && sessionBudgetUsd <= 0) return CONTINUE;

  // Per-op, not process-global. `routing.authSource` is stamped at op creation
  // from the credential this op actually runs on (chat-runner/create-op.ts,
  // agent-runner/register-adapter.ts) and is the same field cost-recording.ts
  // books the op's ledger row under. cost-tracker's getResolvedAuthSource() is
  // one value for the whole process — with two sessions in flight it would
  // exempt an API-key op because a subscription op resolved last, or stop a
  // subscription op for spend it never incurred.
  //
  // isBillableSource is the ONE authority on what counts as money. A hand-
  // rolled `=== "oauth"` here disagreed with it: a local-model (sentinel) op,
  // whose marginal cost is also zero, was stopped for API-key spend booked
  // earlier in the same session.
  if (!isBillableSource(op.contextPack?.routing?.authSource)) return CONTINUE;

  if (dailyBudgetUsd > 0) {
    const spent = getTodayBillableCost().costUsd;
    if (spent >= dailyBudgetUsd) {
      return {
        stop: true,
        reason: "spend-ceiling",
        detail: `today's API spend ($${spent.toFixed(2)}) reached the configured daily budget ($${dailyBudgetUsd.toFixed(2)})`,
      };
    }
  }

  if (sessionBudgetUsd > 0 && op.sessionId) {
    const spent = getSessionBillableCost(op.sessionId).costUsd;
    if (spent >= sessionBudgetUsd) {
      return {
        stop: true,
        reason: "spend-ceiling",
        detail: `this session's API spend ($${spent.toFixed(2)}) reached the configured session budget ($${sessionBudgetUsd.toFixed(2)})`,
      };
    }
  }

  return CONTINUE;
}

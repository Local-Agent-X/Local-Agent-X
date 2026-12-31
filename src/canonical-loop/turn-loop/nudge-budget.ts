/**
 * The shared nudge budget — one cap per op across EVERY guard.
 *
 * Each guard used to carry its own private counter, so nothing bounded what
 * they cost together: a chat op could pay for a dozen extra model calls and
 * nobody saw a total (op-outcomes 2026-09-15: grok-4.6 took 48 nudges and 5.3M
 * tokens on one message; a cleanup guard misread a pasted conversation and
 * spent three more turns arguing with the model about a removal that never
 * happened).
 *
 * A nudge is the harness spending a model call to steer. Past a handful, the
 * steering is not working and the turn should end and say so — so the budget
 * is deliberately small and lane-shaped, not per-guard.
 *
 * Recovery re-drives are NOT steering: a transient provider error tells the
 * model nothing about its own work, and dropping the resume message would
 * strand the op mid-task. They are exempt, and only they.
 */
import { readOp } from "../../ops/op-store.js";
import { getMiddlewareState } from "../middlewares/state.js";
import { createLogger } from "../../logger.js";
import type { GuardFire } from "./guard-fire.js";
import { KEEP_USER_POSTED } from "../middlewares/keep-user-posted.js";

const logger = createLogger("canonical-loop.nudge-budget");

/** Someone is watching a chat turn and can redirect it themselves; an
 *  unattended lane has only the harness. app_build spends its budget on the
 *  verify gates (render/build/spec/design each retry their own check). */
const BUDGET_BY_OP_TYPE: Record<string, number> = {
  chat_turn: 4,
  app_build: 16,
};
const DEFAULT_BUDGET = 8;

const EXEMPT_REASONS = new Set(["adapter-retry"]);

/**
 * Guards whose firing is bounded BY CONSTRUCTION, so they do not draw on the
 * shared pool. The budget exists to cap guards that could fire without limit;
 * these two cannot, and they are the ones that END a stuck op:
 *   budget-ladder   three rungs a checkpoint stretch (25/50/75%), each silent unless its
 *                   share of the budget went by in dry steps (waits left out);
 *   loop-detection  NUDGE_CEILING warnings, then it aborts the turn.
 *
 * In a flat first-come pool they lost to cheaper voices. muse's grade-school
 * op (2026-09-17) spent its 4 on two "a tool call failed" notices the model had
 * already acted on, the 25% rung, and one more failure notice — so the 50%
 * rung was refused and the op wandered on, unsteered, for 60+ turns without
 * writing a line. The pool's own contract is that steering stops when it isn't
 * working; the guards that decide it isn't working must be able to say so.
 *
 * keep-user-posted is bounded too (MAX_FIRES): its note, and the one warning
 * that may follow it, fire only after a turn that called tools, which the loop
 * answers anyway, and the one step it may hold back for want of a word to the
 * user is at most one per note. In the pool, a long chat run's status notes
 * would refuse the guards above.
 *
 * answer-before-ceiling fires once per op, and its note is the one that gets an
 * answer-only op's answer written before the token ceiling ends it with none.
 */
const SELF_BOUNDED_GUARDS = new Set(["budget-ladder", "loop-detection", KEEP_USER_POSTED, "answer-before-ceiling"]);

/**
 * Guards that speak about the WORK itself, not about how the turn is going.
 * One of them reports what the harness observed (build-verify: a red build's
 * own output). The other four carry a model's reading and say so: a check a
 * model wrote that exited non-zero, an audit's list of items it could not see,
 * a second pass's list of possible regressions, a screenshot judge's score
 * (decide-outcome-gate-contract.ts READERS words them). Either way their note
 * is the one that can still change the deliverable.
 *
 * They lose a flat pool to chatter. muse's wordy op (2026-09-17) spent its 4
 * on "a tool call failed" notices; the spec audit then listed 2 items from the
 * request and its nudge was refused, so the op ended one failing test short of
 * green with the audit's list in hand and no way to put it to the model.
 *
 * So they get a SMALL POOL OF THEIR OWN, on top of the shared one: they can
 * speak twice however the shared pool was spent, and the shared pool is
 * unchanged for everyone else. Past their own pool they queue for the shared
 * one like any other guard, so this adds a bounded two nudges, not a bypass.
 * The pool decides only whether a note is written, never how it is worded.
 */
const VERDICT_GUARDS = new Set(["build-verify", "spec-probe", "spec-audit", "regression-audit", "design-verify"]);
const VERDICT_POOL = 2;

export function nudgeBudgetFor(opType: string | undefined): number {
  return BUDGET_BY_OP_TYPE[opType ?? ""] ?? DEFAULT_BUDGET;
}

interface BudgetState { spent: number; verdictSpent: number }

/** Which counter a nudge from `source` would draw on, or null when the op has
 *  nothing left for it. Exempt and self-bounded guards draw on none. */
function chargeFor(opId: string, source: GuardFire, state: BudgetState): "none" | "verdict" | "shared" | null {
  if (EXEMPT_REASONS.has(source.reason) || SELF_BOUNDED_GUARDS.has(source.name)) return "none";
  // A note about the work draws on its own pool first, then queues for the shared one.
  if (VERDICT_GUARDS.has(source.name) && state.verdictSpent < VERDICT_POOL) return "verdict";
  return state.spent < nudgeBudgetFor(readOp(opId)?.type) ? "shared" : null;
}

function budgetState(opId: string): BudgetState {
  return getMiddlewareState<BudgetState>(opId, "nudge-budget", () => ({ spent: 0, verdictSpent: 0 }));
}

/** Would a nudge from `source` be written right now? Charges nothing. For a
 *  caller that must decide BEFORE the nudge is appended whether the turn goes
 *  on (continuation-guard.ts): a turn kept open for a nudge the budget then
 *  refuses re-drives the model with nothing new to answer. */
export function nudgeBudgetAllows(opId: string, source: GuardFire): boolean {
  return chargeFor(opId, source, budgetState(opId)) !== null;
}

/** Charge one nudge against the op's budget. False → the caller must NOT
 *  append: the budget is gone and the turn has to end on what it has. */
export function consumeNudgeBudget(opId: string, source: GuardFire): boolean {
  const state = budgetState(opId);
  const charge = chargeFor(opId, source, state);
  if (charge === null) {
    logger.info(`op=${opId} nudge budget spent (${nudgeBudgetFor(readOp(opId)?.type)}) — "${source.name}" refused`);
    return false;
  }
  if (charge === "verdict") state.verdictSpent++;
  else if (charge === "shared") state.spent++;
  return true;
}

/** Nudges charged to this op so far. */
export function nudgesSpent(opId: string): number {
  return budgetState(opId).spent;
}

/**
 * Answer before the ceiling — an op whose product is its answer is told to
 * write it while the budget still pays for the turn that writes it.
 *
 * The token ceiling (checkpoint-stop.ts evaluateTokenCeiling) ends an op after
 * the turn that crosses it. For a worker that makes something, the work is on
 * disk and kept. For an answer-only op (ANSWER_ONLY_OP_TYPES: a figures pass,
 * a pre-publish review) the product is the last message, and a pass stopped
 * mid-search has none: overnight 2026-12-20, 62 figures passes ended at the
 * ceiling mid-fetch, 19.3M input tokens, and not one wrote its table. Nothing
 * reached the ledger, so the chat planned and paid for the same figures again.
 *
 * Fires once, before a turn, when the tokens left on the ceiling's own meter
 * (aggregateOpUsage, input + output) cover fewer than two turns at the last
 * turn's cost. Each turn's prompt carries the whole history, so the last turn
 * is the cheapest estimate of the next; two gives the answer turn room if the
 * model takes one more step first. A fact from the meter, not a percentage:
 * a pass whose turns are small is never interrupted.
 */
import { type CanonicalMiddleware, producesWork } from "./types.js";
import { getMiddlewareState } from "./state.js";
import { aggregateOpUsage } from "../op-usage.js";

interface CeilingState {
  /** Meter total at the previous turn, null before the first. */
  lastTotal: number | null;
  told: boolean;
}

const KEY = "answer-before-ceiling";

/** Turns of the last turn's cost that must still fit, or the op is told to answer. */
export const TURNS_OF_ROOM = 2;

function answerNowNudge(): string {
  return [
    `SYSTEM: this check's budget has room for about one more turn. Write your final answer now, from what you have already found, in the form your brief asks for.`,
    `Do not search or fetch again. For anything you did not get to, say so where it belongs (a figure you found no source for is unverified). An answer that covers part of the list is kept; no answer loses all of it.`,
  ].join("\n");
}

export const answerBeforeCeilingMiddleware: CanonicalMiddleware = {
  name: "answer-before-ceiling",
  when: (ctx) => !producesWork(ctx),

  beforeTurn(ctx) {
    const maxTokens = ctx.op.contextPack?.budget?.maxTokens;
    if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) return { kind: "continue" };
    const state = getMiddlewareState<CeilingState>(ctx.op.id, KEY, () => ({ lastTotal: null, told: false }));
    if (state.told) return { kind: "continue" };
    const usage = aggregateOpUsage(ctx.op.id);
    const total = usage.usageInputTokens + usage.usageOutputTokens;
    const lastTurn = state.lastTotal === null ? null : total - state.lastTotal;
    state.lastTotal = total;
    if (lastTurn === null || lastTurn <= 0) return { kind: "continue" };
    if (maxTokens - total >= TURNS_OF_ROOM * lastTurn) return { kind: "continue" };
    state.told = true;
    return { kind: "nudge", next: "finish", message: answerNowNudge(), reason: "answer-before-ceiling" };
  },
};

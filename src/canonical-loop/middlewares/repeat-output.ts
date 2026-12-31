/**
 * Repeat-output breaker — the model emits the SAME visible answer, turn after
 * turn, going nowhere. This is the content-repetition sibling to the existing
 * loop/stall guards, and it watches the one signal none of them do:
 *
 *   - loop-detection keys on tool-call IDENTITY (a model that varies its args —
 *     e.g. Grok reissuing slightly-different tool_search queries — slips past it,
 *     and it bails entirely on tool-less turns).
 *   - mid-turn-stale keys on EVIDENCE-COUNT staleness (tool calls that produce
 *     results read as progress, so a text loop that still calls a tool looks
 *     "productive").
 *   - repeat-failure keys on same-tool same-ERROR.
 *
 * When a model repeats its OUTPUT — identical or near-identical assistant text —
 * across turns, all of those stay silent. Observed live: a grok-4.3 chat spun
 * out ~15 identical replies and nothing broke it; only the user's stop button
 * did. This closes that hole.
 *
 * Compares each turn's normalized text against the last few (a small ring, so it
 * catches A,A,A AND short-period A,B,A,B alternation) by token-set similarity.
 * The third copy in a row gets a NUDGE, the fourth another, the fifth an ABORT.
 * From the third on the copies also leave the model's view, which is what gives
 * the nudge a chance (turn-loop/repeated-steps.ts reads the count kept here). Unlike loop-
 * detection — which stays nudge-only on interactive because a repeated tool CALL
 * can be legitimately user-wanted — repeated prose with nothing landing has no
 * legitimate form, so the abort fires on every lane. A successful call with an
 * observable effect (isMutationTool) clears the count: a batch narrates each
 * item in near-identical words ("Updating contact 14 of 200…") while every
 * update lands, and that is progress, not a loop. Short turns are ignored (a repeated
 * "ok"/"done" is not a runaway worth killing a turn over). Per-op state, cleared
 * on op-terminal like its siblings.
 */
import { type CanonicalMiddleware } from "./types.js";
import { getMiddlewareState } from "./state.js";
import { isMutationTool } from "../../tool-mutation-check.js";
import { COLLAPSE_AT, REPEAT_LOOKBACK } from "../turn-loop/repeated-steps.js";

const ABORT_AT = 4;        // consecutive repeats before the hard stop
const MIN_TOKENS = 8;      // ignore short acks — too little signal, not a runaway
const SIMILAR_THRESHOLD = 0.9;

/** Lowercase, strip to alphanumeric tokens — so trivial punctuation/markdown
 *  churn doesn't hide a repeat. Exported for testing. */
export function normalizeForRepeat(text: string): string[] {
  return (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** Token-set Jaccard ≥ threshold. Near-identical prose scores ~1.0; two
 *  genuinely different answers score well below. Exported for testing. */
export function outputsSimilar(a: string[], b: string[], threshold = SIMILAR_THRESHOLD): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  const union = sa.size + sb.size - inter;
  return union > 0 && inter / union >= threshold;
}

interface RepeatState {
  recent: string[][]; // normalized token lists of the last REPEAT_LOOKBACK substantive turns
  repeats: number;    // consecutive turns whose output matched something recent
  /** The turn `repeats` was last counted on, when its reply is a copy. */
  copyTurn: number;
}

function repeatState(opId: string): RepeatState {
  return getMiddlewareState<RepeatState>(opId, "repeat-output", () => ({ recent: [], repeats: 0, copyTurn: -1 }));
}

/** How many copies in a row this turn's reply is, for its row; 0 when it
 *  repeats nothing, made progress, or is a reply the model ended on. */
export function repeatsThisTurn(opId: string, turnIdx: number): number {
  const state = repeatState(opId);
  return state.copyTurn === turnIdx ? state.repeats : 0;
}

/** The start of a reply, for the user's notice. No brackets or quotes: the
 *  notice is quoted to the model inside a bracketed note (harness-text.ts). */
function opening(text: string): string {
  const line = text.replace(/\*\*|[`"()[\]]/g, "").replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 160).trimEnd()}…` : line;
}

export const repeatOutputMiddleware: CanonicalMiddleware = {
  name: "repeat-output",

  afterModelCall(ctx) {
    const tokens = normalizeForRepeat(ctx.assistantContent);
    if (tokens.length < MIN_TOKENS) return { kind: "continue" };

    const state = repeatState(ctx.op.id);

    const matched = state.recent.some((prev) => outputsSimilar(tokens, prev));
    state.repeats = matched ? state.repeats + 1 : 0;
    state.recent.push(tokens);
    if (state.recent.length > REPEAT_LOOKBACK) state.recent.shift();

    // The model ended this turn itself, with words only: it stops here unless
    // something reopens it, so the repeat was CAUSED by a reopen (a waiting
    // model pushed to continue restates its question). Pushing again only
    // adds another copy, and aborting turns its honest stop into a failure.
    // The runaway this breaker exists for keeps going on its own (tool calls,
    // or a turn the provider did not end), and that is where it still bites.
    if (ctx.modelEnded && ctx.toolCalls.length === 0) return { kind: "continue" };
    if (matched) state.copyTurn = ctx.turnIdx;

    if (state.repeats >= ABORT_AT) {
      const msg =
        `Stopped: the model sent the same reply ${state.repeats + 1} times in a row and got nowhere, ` +
        `even after it was told to change course. It kept coming back to: "${opening(ctx.assistantContent)}" ` +
        `If you know that is wrong, say so when you continue.`;
      ctx.onEvent?.({ type: "stream", delta: msg });
      return { kind: "abort", reason: "repeat-output", message: msg };
    }

    if (state.repeats >= COLLAPSE_AT) {
      return {
        kind: "nudge",
        next: "either",
        reason: "repeat-output",
        message:
          `You've produced essentially the same response ${state.repeats + 1} times in a row. ` +
          `Copies that brought back nothing new are left out of the chat you are shown. ` +
          `Before you build on what it claims, open what the claim rests on (the file, the command output, the picture) ` +
          `and check it says that: the claim may be wrong. Then take a different step, give a genuinely new answer, ` +
          `or end the turn and say what is in the way. Do not restate it.`,
      };
    }

    return { kind: "continue" };
  },

  afterToolExecution(ctx) {
    if (ctx.toolResults.some((r) => r.status === "ok" && isMutationTool(r.toolName))) repeatState(ctx.op.id).repeats = 0;
    return { kind: "continue" };
  },
};

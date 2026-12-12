/**
 * Keep the user posted on a long chat run.
 *
 * The provider riders tell the model not to narrate each call, since the user
 * sees the tool cards. But on a long run the cards are all the user gets:
 * 2026-12-10, a chat turn set up an image model over 25 steps and 13 minutes,
 * and the owner, watching from the phone, saw only commands and some red, with
 * no word on what was happening or what had failed ("I as a user dont know
 * whats happeinng").
 *
 * So after a quiet stretch (QUIET_STEPS steps, or QUIET_MS with at least
 * MIN_STEPS steps, with no reply text) the model is asked for a sentence or
 * two: what it has done, what it is doing, and what failed or needs the user.
 *
 * A note the model can skip is a request: 2026-12-11 (op_chat_turn_1216a539bfeb405b)
 * Opus got two of them, answered each with more tool calls and no word, and
 * the owner waited four minutes on a yes/no question. So the step right after
 * a note must carry the words: one that calls tools without them has those
 * calls left unrun (skipToolDispatch, answered as every skipped call is,
 * turn-loop/orphan-tool-results.ts) and is told to write the update first.
 * Once per note, so a model that still says nothing is let go, not looped.
 * The tools stay advertised throughout: dropping them for a step would break
 * the prompt cache's prefix, and a provider refuses a history of tool calls
 * sent with no tools.
 *
 * Chat turns only: a voice turn would speak it aloud mid-run, and a background
 * worker has no one watching. The note fires only after a turn that called
 * tools, so the loop takes another turn anyway and the note adds no model
 * call; holding back a step's calls adds one, once per note. That, and
 * MAX_FIRES, is why nudge-budget.ts lists it as self-bounded. It sits last in
 * the stack, so a guard with evidence about the work speaks first.
 * Provider-agnostic: it reads only the turn's text and tool calls.
 */
import { OP_TYPE } from "../../ops/op-types.js";
import type { CanonicalMiddleware } from "./types.js";
import { getMiddlewareState } from "./state.js";

export const KEEP_USER_POSTED = "keep-user-posted";

const QUIET_STEPS = 8;
const QUIET_MS = 90_000;
const MIN_STEPS = 3;
const MAX_FIRES = 8;
/** Shorter than this is not a word to the user ("Done.", a stray token). */
const MIN_WORDS_CHARS = 12;

/** `owed`: a note fired and the model has not yet written to the user since. */
interface PostedState { lastWordsAt: number; quietSteps: number; fires: number; owed: boolean }

const stateOf = (opId: string) =>
  getMiddlewareState<PostedState>(opId, KEEP_USER_POSTED, () => ({ lastWordsAt: Date.now(), quietSteps: 0, fires: 0, owed: false }));

const saysSomething = (text: string) => text.trim().length >= MIN_WORDS_CHARS;

export const keepUserPostedMiddleware: CanonicalMiddleware = {
  name: KEEP_USER_POSTED,
  when: (ctx) => ctx.op.type === OP_TYPE.chatTurn,

  afterModelCall(ctx) {
    const state = stateOf(ctx.op.id);
    if (!state.owed) return { kind: "continue" };
    state.owed = false;
    if (saysSomething(ctx.assistantContent) || ctx.toolCalls.length === 0) return { kind: "continue" };
    // As loop-detection's skip does: the rest of the step sees no calls run.
    ctx.toolCalls.length = 0;
    return {
      kind: "nudge",
      reason: KEEP_USER_POSTED,
      skipToolDispatch: true,
      message:
        "Those tool calls were not run: the user is still waiting for a word from you. " +
        "First write them one or two plain sentences on what you have done, what you are doing now, " +
        "and anything that failed or needs them. Then make the calls again if they are still needed.",
    };
  },

  afterToolExecution(ctx) {
    const now = Date.now();
    const state = stateOf(ctx.op.id);
    if (saysSomething(ctx.assistantContent)) {
      state.lastWordsAt = now;
      state.quietSteps = 0;
      return { kind: "continue" };
    }
    if (ctx.toolCalls.length === 0) return { kind: "continue" };
    state.quietSteps++;
    const quietMs = now - state.lastWordsAt;
    const quiet = state.quietSteps >= QUIET_STEPS || (state.quietSteps >= MIN_STEPS && quietMs >= QUIET_MS);
    if (!quiet || state.fires >= MAX_FIRES) return { kind: "continue" };
    state.fires++;
    state.owed = true;
    const steps = state.quietSteps;
    state.lastWordsAt = now;
    state.quietSteps = 0;
    const minutes = Math.max(1, Math.round(quietMs / 60_000));
    return {
      kind: "nudge",
      reason: KEEP_USER_POSTED,
      message:
        `The user has not heard from you for ${steps} steps (about ${minutes} min) and sees only the tool cards. ` +
        "In one or two plain sentences, tell them what you have done so far, what you are doing now, " +
        "and anything that failed or needs them. Then carry on with the work.",
    };
  },
};

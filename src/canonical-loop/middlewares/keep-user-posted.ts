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
 * Chat turns only: a voice turn would speak it aloud mid-run, and a background
 * worker has no one watching. It fires only after a turn that called tools, so
 * the loop takes another turn anyway and the note never adds a model call;
 * that, and MAX_FIRES, is why nudge-budget.ts lists it as self-bounded. It
 * sits last in the stack, so a guard with evidence about the work speaks
 * first. Provider-agnostic: it reads only the turn's text and tool calls.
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

interface PostedState { lastWordsAt: number; quietSteps: number; fires: number }

export const keepUserPostedMiddleware: CanonicalMiddleware = {
  name: KEEP_USER_POSTED,
  when: (ctx) => ctx.op.type === OP_TYPE.chatTurn,

  afterToolExecution(ctx) {
    const now = Date.now();
    const state = getMiddlewareState<PostedState>(ctx.op.id, KEEP_USER_POSTED, () => ({ lastWordsAt: now, quietSteps: 0, fires: 0 }));
    if (ctx.assistantContent.trim().length >= MIN_WORDS_CHARS) {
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

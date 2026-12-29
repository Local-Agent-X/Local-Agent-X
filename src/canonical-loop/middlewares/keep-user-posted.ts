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
 * the owner waited four minutes on a yes/no question. So a step that calls
 * tools with no word can have those calls left unrun (skipToolDispatch,
 * answered as turn-loop/orphan-tool-results.ts answers a withheld call).
 *
 * Never on the first silent step after a note, though. That is how it worked
 * until 2026-12-21 (op_chat_turn_1c349ce226f94bda): the step after the note
 * was six file writes the model had spent 90 seconds and 10.7k output tokens
 * on, written before it could know calls would be dropped, and all six were
 * thrown away and written again. Work is only held back once the model has
 * been told it will be. The ladder, each rung only while the model stays
 * silent:
 *   1. the note asks for the words;
 *   2. the next step's calls RUN, and a second note says they ran and that
 *      calls in a reply without the words will not;
 *   3. the step after that has its calls left unrun, once, and the model is
 *      then let go rather than looped.
 * Words at any rung end it. Forcing a words-only step at the provider instead
 * (tool_choice none) was weighed and left: it re-reads the whole conversation
 * uncached on Anthropic, the Claude CLI lane and Ollama cannot ask for it, and
 * a step with no tool call ends a chat turn. The tools stay advertised
 * throughout for the same reason: dropping them for a step would break the
 * prompt cache's prefix, and a provider refuses a history of tool calls sent
 * with no tools.
 *
 * Chat turns only: a voice turn would speak it aloud mid-run, and a background
 * worker has no one watching. Both notes fire only after a turn that called
 * tools, so the loop takes another turn anyway and neither adds a model call;
 * holding back a step's calls adds one, at most once per first note. That, and
 * MAX_FIRES, is why nudge-budget.ts lists it as self-bounded. It sits last in
 * the stack, so a guard with evidence about the work speaks first; a step
 * where one does leaves the ladder where it was.
 * Provider-agnostic: it reads only the turn's text and tool calls. That text
 * has to hold every word the model wrote to the user. The same op is where it
 * did not: the newer Claude models write their notes between tool calls as
 * thinking blocks, so 74 steps of notes read as silence and this fired 17
 * times at a model that had been writing all along. Those notes are text now
 * (anthropic-client/thinking-display.ts; providers/provider-notes-to-user.test.ts
 * says where every provider's arrive).
 */
import { OP_TYPE } from "../../ops/op-types.js";
import type { CanonicalMiddleware } from "./types.js";
import { getMiddlewareState } from "./state.js";

export const KEEP_USER_POSTED = "keep-user-posted";
/** The directive reason of the one step whose calls are left unrun, so the
 *  commit seam can tell those calls plainly that they were not run. */
export const WORDS_FIRST_WITHHELD = "words-first-withheld";

const QUIET_STEPS = 8;
const QUIET_MS = 90_000;
const MIN_STEPS = 3;
const MAX_FIRES = 8;
/** Shorter than this is not a word to the user ("Done.", a stray token). */
const MIN_WORDS_CHARS = 12;

/**
 * `owed`: a note fired and the model has not written to the user since.
 * `warned`: it has also been told that calls in a reply without the words
 * will not be run. Only a warned step is ever held back.
 */
interface PostedState { lastWordsAt: number; quietSteps: number; fires: number; owed: boolean; warned: boolean }

const stateOf = (opId: string) =>
  getMiddlewareState<PostedState>(opId, KEEP_USER_POSTED, () => ({ lastWordsAt: Date.now(), quietSteps: 0, fires: 0, owed: false, warned: false }));

const saysSomething = (text: string) => text.trim().length >= MIN_WORDS_CHARS;

const WHAT_TO_SAY = "what you have done so far, what you are doing now, and anything that failed or needs them";

export const keepUserPostedMiddleware: CanonicalMiddleware = {
  name: KEEP_USER_POSTED,
  when: (ctx) => ctx.op.type === OP_TYPE.chatTurn,

  afterModelCall(ctx) {
    const state = stateOf(ctx.op.id);
    if (!state.owed) return { kind: "continue" };
    if (saysSomething(ctx.assistantContent) || ctx.toolCalls.length === 0) {
      state.owed = false;
      state.warned = false;
      return { kind: "continue" };
    }
    // Not yet told its calls would be dropped: they run, and afterToolExecution says so.
    if (!state.warned) return { kind: "continue" };
    state.owed = false;
    state.warned = false;
    // As loop-detection's skip does: the rest of the step sees no calls run.
    ctx.toolCalls.length = 0;
    return {
      kind: "nudge",
      next: "carry-on",
      reason: WORDS_FIRST_WITHHELD,
      skipToolDispatch: true,
      message:
        "Those tool calls were not run, as the last note said: the user is still waiting for a word from you. " +
        `Write them one or two plain sentences on ${WHAT_TO_SAY}. ` +
        "Make the calls again in that same reply if they are still needed.",
    };
  },

  afterToolExecution(ctx) {
    const now = Date.now();
    const state = stateOf(ctx.op.id);
    if (saysSomething(ctx.assistantContent)) {
      state.lastWordsAt = now;
      state.quietSteps = 0;
      state.owed = false;
      state.warned = false;
      return { kind: "continue" };
    }
    if (ctx.toolCalls.length === 0) return { kind: "continue" };
    if (state.owed && !state.warned) {
      state.warned = true;
      return {
        kind: "nudge",
        next: "carry-on",
        reason: KEEP_USER_POSTED,
        message:
          "Your tool calls ran, but that reply had no words for the user, who still sees only the tool cards. " +
          `Begin your next reply with one or two plain sentences telling them ${WHAT_TO_SAY}; your tool calls can follow in the same reply. ` +
          "Tool calls in a next reply without those sentences will not be run.",
      };
    }
    state.quietSteps++;
    const quietMs = now - state.lastWordsAt;
    const quiet = state.quietSteps >= QUIET_STEPS || (state.quietSteps >= MIN_STEPS && quietMs >= QUIET_MS);
    if (!quiet || state.fires >= MAX_FIRES) return { kind: "continue" };
    state.fires++;
    state.owed = true;
    state.warned = false;
    const steps = state.quietSteps;
    state.lastWordsAt = now;
    state.quietSteps = 0;
    const minutes = Math.max(1, Math.round(quietMs / 60_000));
    return {
      kind: "nudge",
      next: "carry-on",
      reason: KEEP_USER_POSTED,
      message:
        `The user has not heard from you for ${steps} steps (about ${minutes} min) and sees only the tool cards. ` +
        `Begin your next reply with one or two plain sentences telling them ${WHAT_TO_SAY}. ` +
        "Your tool calls can follow in that same reply, so the work carries on.",
    };
  },
};

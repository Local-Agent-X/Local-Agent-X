/**
 * Barge-in: words the user says during a Handler mode turn land at once,
 * not after the step.
 *
 * A reply the model is still writing is already cut when the user speaks
 * (each adapter's stream checks the inject queue, `cutOffByUser`). What was
 * left were the actions it had already asked for: a step is often four
 * (switch, press, type, look), and every one ran after "no, the other one",
 * each a second or more, the wrong ones included. Here a drive turn's batch
 * runs under a signal that also fires when the user's words arrive, so the
 * action under way stops (the input driver checks the signal between key
 * presses and mouse moves, waits end early, and its result says the user
 * spoke: USER_SPOKE in input-tools.ts), and the actions not yet
 * started are answered as not done. The words then reach the model as the
 * next step's input (inject-drain.ts).
 *
 * Only drive turns: there every tool drives the screen or the orb, and an
 * action that is wrong now is worse than one left undone. An ordinary chat's
 * batch (file writes, commands) is not cut midway.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { hasInjects } from "../agent-loop/inject-queue.js";
import { USER_SPOKE } from "../tools/input-driver.js";
import { toolMessage } from "../tool-execution/tool-message-carry.js";
import { isDriveTurn } from "./turn-surface.js";

/** How often a running action checks whether the user has spoken. */
export const BARGE_IN_POLL_MS = 100;

/** Said for an action the user's words came before. */
export const NOT_DONE_TEXT =
  "Not done: the user spoke before this action ran. Read what they said, then do that instead.";

export interface BargeIn {
  /** The signal the batch runs under: the turn's own, or the user's words. */
  signal: AbortSignal | undefined;
  /** The user has spoken since the batch began. */
  heard(): boolean;
  dispose(): void;
}

const NONE = (signal: AbortSignal | undefined): BargeIn => ({ signal, heard: () => false, dispose: () => {} });

/** The batch's barge-in, for a drive turn; a pass-through for any other. */
export function bargeIn(sessionId: string | undefined, signal: AbortSignal | undefined): BargeIn {
  if (!sessionId || !isDriveTurn(sessionId)) return NONE(signal);
  const words = new AbortController();
  let heard = hasInjects(sessionId);
  if (heard) words.abort(USER_SPOKE);
  const timer = heard ? undefined : setInterval(() => {
    if (!hasInjects(sessionId)) return;
    heard = true;
    words.abort(USER_SPOKE);
    clearInterval(timer);
  }, BARGE_IN_POLL_MS);
  timer?.unref?.();
  return {
    signal: signal ? AbortSignal.any([signal, words.signal]) : words.signal,
    heard: () => heard,
    dispose: () => clearInterval(timer),
  };
}

/** The answer for each call the user's words came before. */
export function notDoneResults(calls: ReadonlyArray<{ id: string }>): ChatCompletionMessageParam[] {
  return calls.map((c) => toolMessage(c.id, { content: NOT_DONE_TEXT, isError: true }));
}

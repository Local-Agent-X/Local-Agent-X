/**
 * Side work on a local model waits for its conversation to go quiet.
 *
 * A local runtime keeps one prompt in its cache per slot. A conversation's
 * next turn reuses the prompt its last one left there, so it reads only what
 * is new: 0.3 s to the first word on qwen4:35b-a3b with a 65k-token voice
 * prompt. One short request to the same model in between (a memory write, a
 * classifier) replaced that prompt, and the next turn read all 65k again: 50 s
 * to the first word on a 5090 (2026-12-16).
 *
 * Side work stays on the chat model (owner, 2026-09-23: schedule it, never
 * route it to another model), so it is scheduled: a one-shot call made inside
 * runAsSideWork, while a chat to the same model ended less than
 * CONVERSATION_QUIET_MS ago, waits until the model has been quiet that long.
 * Only work that says nothing waits on it is held (the memory write and the
 * plan notice after a turn); every other call runs at once, since someone may
 * be waiting on it: a manual compaction ran right after a chat. A runtime
 * with two or more slots keeps the chat's prompt in a slot of its own, so
 * nothing waits there. No call waits longer than MAX_SIDE_CALL_HOLD_MS: a conversation
 * that never pauses pays one reread per hold instead of one per turn.
 */

import { createLogger } from "../logger.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { isServingChat, lastChatEndedAt } from "./residency.js";
import { sleep } from "../util/time.js";

const logger = createLogger("local-runtimes.conversation-quiet");

const sideWorkScope = new AsyncLocalStorage<true>();

/** Run `fn` as work nothing waits on: its local model calls wait for the
 *  model's conversation to go quiet. */
export function runAsSideWork<T>(fn: () => T): T {
  return sideWorkScope.run(true, fn);
}

/** Told each time a one-shot call to a local model ends. */
const sideCallListeners: Array<(model: string) => void> = [];

/**
 * Hear of every one-shot call to a local model as it ends. On a runtime with
 * one slot such a call has replaced the conversation's prompt, so whoever
 * keeps that prompt ready puts it back
 * (agent-request/prepare-request/opening-while-idle.ts).
 */
export function onSideCallEnded(listener: (model: string) => void): void {
  sideCallListeners.push(listener);
}

/** A one-shot call to `model` has ended (llm-dispatch/local-slot.ts). */
export function sideCallEnded(model: string): void {
  for (const listener of sideCallListeners) {
    try { listener(model); } catch (e) { logger.warn(`${model}: a listener for the end of a side call threw: ${(e as Error).message}`); }
  }
}

/** How long a model must go without a chat request before side work runs on
 *  it. A voice reply is spoken and answered within this; a typed one, mostly. */
export const CONVERSATION_QUIET_MS = 3 * 60_000;

/** The longest a call is held, however busy the conversation stays. */
export const MAX_SIDE_CALL_HOLD_MS = 15 * 60_000;

export interface QuietDeps {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  serving: (model: string) => boolean;
  lastEnded: (model: string) => number | null;
  sideWork: () => boolean;
}

const defaults: QuietDeps = { now: Date.now, sleep, serving: isServingChat, lastEnded: lastChatEndedAt, sideWork: () => sideWorkScope.getStore() === true };

/** How long `model` still has to stay quiet, 0 when it already has. */
function quietLeftMs(model: string, d: QuietDeps): number {
  if (d.serving(model)) return CONVERSATION_QUIET_MS;
  const ended = d.lastEnded(model);
  return ended === null ? 0 : Math.max(0, ended + CONVERSATION_QUIET_MS - d.now());
}

/**
 * Wait, when this call should, until `model`'s conversation has been quiet for
 * CONVERSATION_QUIET_MS. Returns the milliseconds waited (0 when it ran at once).
 */
export async function whenConversationQuiet(
  model: string, slots: number, signal?: AbortSignal, deps: Partial<QuietDeps> = {},
): Promise<number> {
  const d = { ...defaults, ...deps };
  if (slots > 1 || !d.sideWork()) return 0;
  const started = d.now();
  let left = quietLeftMs(model, d);
  if (left === 0) return 0;
  logger.info(`${model}: side call held until the conversation is quiet, so its prompt stays cached`);
  while (left > 0 && !signal?.aborted) {
    const holdLeft = MAX_SIDE_CALL_HOLD_MS - (d.now() - started);
    if (holdLeft <= 0) {
      logger.info(`${model}: side call ran after ${Math.round(MAX_SIDE_CALL_HOLD_MS / 60_000)} min held; the conversation never paused`);
      break;
    }
    await d.sleep(Math.min(left, holdLeft), signal);
    left = quietLeftMs(model, d);
  }
  return d.now() - started;
}

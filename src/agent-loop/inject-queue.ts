/**
 * Inject queue — Step 4 of JARVIS-mode. Per-session FIFO of user
 * messages submitted DURING an in-flight agent turn. The chat-ws
 * handler enqueues; the interjectDrainMiddleware drains at the start
 * of each iteration so the agent sees the user's mid-turn input on its
 * very next iteration.
 *
 * This bypasses the turn-lock entirely — the lock guards "start a NEW
 * turn for this session," but inject is "tack onto the EXISTING turn."
 * The user can keep typing during a multi-tool-loop and each message
 * lands inline.
 *
 * Each queued item carries an ID so the client can correlate the
 * `inject_queued` echo with the eventual `inject_consumed` event and
 * lift its "queued" visual state off the corresponding bubble.
 */

import { randomUUID } from "node:crypto";
import { OP_TYPE } from "../ops/op-types.js";
import type { RawAttachment } from "../agent-request/attachments.js";
import { messageIdsOf, parseSentMessageIds, type SentMessageIds } from "../broker-transport/vendor/message-ids.js";

/** `attachments`: the files the user sent with the message (a photo), read
 *  into the turn beside its text when it is drained. `clientMessageId`: the id
 *  of the `chat` frame it came in on, when it was one. `typed`: the owner sent
 *  it from a signed-in client; absent for a message the app queued itself (a
 *  task another chat handed over, a new instruction to an agent).
 *  `composedByApp`: the owner sent it, with a button whose words the page
 *  wrote; memory does not learn them as the owner's, and no gate reads it.
 *  `typedParts`: the pieces of a `typed` message the owner typed, when the page
 *  wrote the rest (session/typed-parts.ts). */
export interface InjectItem { id: string; text: string; attachments?: RawAttachment[]; clientMessageId?: string; typed?: true; composedByApp?: true; typedParts?: string[] }

const queues = new Map<string, InjectItem[]>();

export function pushInject(sessionId: string, message: string, injectId?: string, attachments?: RawAttachment[], clientMessageId?: string, typed?: true, composedByApp?: true, typedParts?: string[]): string {
  const id = injectId || randomUUID();
  const files = attachments && attachments.length > 0 ? attachments : undefined;
  if (!sessionId || (!message && !files)) return id;
  let q = queues.get(sessionId);
  if (!q) { q = []; queues.set(sessionId, q); }
  q.push({ id, text: message, ...(files ? { attachments: files } : {}), ...(clientMessageId ? { clientMessageId } : {}), ...(typed ? { typed } : {}), ...(composedByApp ? { composedByApp } : {}), ...(typedParts ? { typedParts } : {}) });
  return id;
}

/** The ids an inject's message is kept under. An `inject` frame's id is echoed as
 *  it came, so one that is not a message id is left out here. */
export function sentIdsOfInject(item: Pick<InjectItem, "id" | "clientMessageId">): SentMessageIds {
  return parseSentMessageIds({ clientMessageId: item.clientMessageId, injectId: item.id });
}

/** The ids the one message made of several injects is kept under: each one's, in order. */
export function sentIdsOfJoined(items: readonly InjectItem[]): SentMessageIds {
  return parseSentMessageIds({ joinedMessageIds: items.flatMap((item) => messageIdsOf(sentIdsOfInject(item))) });
}

export function drainInjects(sessionId: string): InjectItem[] {
  const q = queues.get(sessionId);
  if (!q || q.length === 0) return [];
  const out = q.slice();
  q.length = 0;
  return out;
}

export function hasInjects(sessionId: string): boolean {
  const q = queues.get(sessionId);
  return !!(q && q.length > 0);
}

/** The id of the message still waiting in the queue that was sent under one of `ids`. */
export function queuedInjectId(sessionId: string, ids: readonly string[]): string | undefined {
  return queues.get(sessionId)?.find((item) => messageIdsOf(sentIdsOfInject(item)).some((id) => ids.includes(id)))?.id;
}

/**
 * Is an identical, un-drained message already waiting in this session's queue?
 * Used to drop a literal double-send — the user re-sends because the turn looks
 * hung — so the same text isn't queued, and answered, twice. Exact match on the
 * (already-trimmed) text; only the un-drained queue is consulted, so a message
 * the running turn has already drained can be sent again.
 */
export function hasQueuedInjectText(sessionId: string, message: string): boolean {
  const q = queues.get(sessionId);
  if (!q || q.length === 0) return false;
  return q.some(item => item.text === message);
}

/**
 * Op types whose runs drain the inject queue mid-flight.
 *
 * `chat_turn` is the user's interactive thread. `agent_spawn` runs on the
 * agent's PRIVATE session (agent-<id>), which the user's chat injects never
 * touch — so opening the gate here only delivers inter-agent messages bridged
 * onto that private session (agency message bus → pushInject), never the
 * user's chat-bound injects. The drain/continue/extend gates in turn-loop,
 * worker, and decide-outcome all key off this single predicate so they can't
 * drift apart.
 */
export function opConsumesInjects(opType: string): boolean {
  return opType === OP_TYPE.chatTurn || opType === OP_TYPE.agentSpawn;
}

/** Test-only / shutdown cleanup. */
export function _resetInjectQueues(): void {
  queues.clear();
}

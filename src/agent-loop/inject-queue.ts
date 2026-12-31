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
import type { ChannelId } from "../channel-context.js";
import { messageIdsOf, parseSentMessageIds, type SentMessageIds } from "../broker-transport/vendor/message-ids.js";

/** `attachments`: the files the user sent with the message (a photo), read
 *  into the turn beside its text when it is drained. `clientMessageId`: the id
 *  of the `chat` frame it came in on, when it was one. `typed`: the owner sent
 *  it from a signed-in client; absent for a message the app queued itself (a
 *  task another chat handed over, a new instruction to an agent).
 *  `composedByApp`: the owner sent it, with a button whose words the page
 *  wrote; memory does not learn them as the owner's, and no gate reads it.
 *  `typedParts`: the pieces of a `typed` message the owner typed, when the page
 *  wrote the rest (session/typed-parts.ts).
 *  `channel`: where it was sent from, when not the desktop app.
 *  `ownerMessage`: its place among all the owner sent (session/turn-starter.ts). */
export interface InjectItem { id: string; text: string; attachments?: RawAttachment[]; clientMessageId?: string; typed?: true; composedByApp?: true; typedParts?: string[]; channel?: ChannelId; ownerMessage?: number }

/** A message that is a turn of its own and waits for its move among the others
 *  (session/turn-order.ts): the messages behind it are not read before it ran. */
export interface WaitingTurn {
  /** The id its client knows it by, when the owner sees it wait in the chat like
   *  any message they typed (a slash command). */
  id?: string;
  start(): void;
  /** The owner pressed Stop. False: it ends there, and leaves the queue. */
  staysBehindStop(): boolean;
}
const isTurn = (waiting: InjectItem | WaitingTurn): waiting is WaitingTurn => "start" in waiting;

/** What waits in each chat, in the order it was sent. */
const queues = new Map<string, Array<InjectItem | WaitingTurn>>();
/** What the owner's Stop held back, by chat, in the same order. It is out of the
 *  queue: no turn reads it and none waits behind it, whoever starts one, until
 *  the owner writes again ({@link takeBackHeld}). */
const held = new Map<string, Array<InjectItem | WaitingTurn>>();
const allIn = (sessionId: string): Array<InjectItem | WaitingTurn> => [...held.get(sessionId) ?? [], ...queues.get(sessionId) ?? []];
const messagesIn = (sessionId: string): InjectItem[] => allIn(sessionId).filter((waiting) => !isTurn(waiting)) as InjectItem[];

export function pushInject(sessionId: string, message: string, injectId?: string, attachments?: RawAttachment[], clientMessageId?: string, typed?: true, composedByApp?: true, typedParts?: string[], channel?: ChannelId, ownerMessage?: number): string {
  const id = injectId || randomUUID();
  const files = attachments && attachments.length > 0 ? attachments : undefined;
  if (!sessionId || (!message && !files)) return id;
  let q = queues.get(sessionId);
  if (!q) { q = []; queues.set(sessionId, q); }
  q.push({ id, text: message, ...(files ? { attachments: files } : {}), ...(clientMessageId ? { clientMessageId } : {}), ...(typed ? { typed } : {}), ...(composedByApp ? { composedByApp } : {}), ...(typedParts ? { typedParts } : {}), ...(channel ? { channel } : {}), ...(ownerMessage ? { ownerMessage } : {}) });
  return id;
}

/** The ids an inject's message is kept under. An `inject` frame's id is echoed as
 *  it came, so one that is not a message id is left out here. */
export function sentIdsOfInject(item: Pick<InjectItem, "id" | "clientMessageId">): SentMessageIds {
  return parseSentMessageIds({ clientMessageId: item.clientMessageId, injectId: item.id });
}

/** Put a turn behind what waits now. */
export function pushWaitingTurn(sessionId: string, turn: WaitingTurn): void {
  queues.set(sessionId, [...(queues.get(sessionId) ?? []), turn]);
}

/** It waits no longer. */
export function dropWaitingTurn(sessionId: string, turn: WaitingTurn): void {
  for (const q of [queues.get(sessionId), held.get(sessionId)]) {
    const at = q?.indexOf(turn) ?? -1;
    if (at >= 0) q!.splice(at, 1);
  }
}

/** Take what has waited longest: a turn, or a message to start one with. */
export function takeOldestWaiting(sessionId: string): { turn: WaitingTurn } | { message: InjectItem } | undefined {
  const oldest = queues.get(sessionId)?.shift();
  if (!oldest) return undefined;
  return isTurn(oldest) ? { turn: oldest } : { message: oldest };
}

/** The messages the running turn is to read: those sent before the next one that is a turn of its own. */
export function drainInjects(sessionId: string): InjectItem[] {
  const q = queues.get(sessionId) ?? [];
  const next = q.findIndex(isTurn);
  return q.splice(0, next < 0 ? q.length : next) as InjectItem[];
}

/** The ids of the owner's own messages the running turn is to read, oldest
 *  first. Not one the app or another agent queued: no client has a row for it,
 *  and nobody is waiting for it to be read. */
export function injectIdsToRead(sessionId: string): string[] {
  const q = queues.get(sessionId) ?? [];
  const next = q.findIndex(isTurn);
  return idsTyped(q.slice(0, next < 0 ? q.length : next));
}

/** The ids of the owner's own messages a Stop held back, their commands
 *  included, oldest first. */
export function heldInjectIds(sessionId: string): string[] {
  return idsTyped(held.get(sessionId) ?? []);
}

const idsTyped = (waiting: ReadonlyArray<InjectItem | WaitingTurn>): string[] => waiting.flatMap((item) => (item.id !== undefined && (isTurn(item) || item.typed) ? [item.id] : []));

/** Whether the running turn has messages to read ({@link drainInjects}). */
export function hasInjects(sessionId: string): boolean {
  const oldest = queues.get(sessionId)?.[0];
  return oldest !== undefined && !isTurn(oldest);
}

/** Whether anything waits, for the running turn or for its own. */
export function isAnythingWaiting(sessionId: string): boolean {
  return (queues.get(sessionId)?.length ?? 0) > 0;
}

/** The owner pressed Stop: what waits now is held back, or ends. */
export function stopQueuedInjects(sessionId: string): void {
  const stays = (queues.get(sessionId) ?? []).filter((waiting) => !isTurn(waiting) || waiting.staysBehindStop());
  queues.delete(sessionId);
  if (stays.length > 0) held.set(sessionId, [...held.get(sessionId) ?? [], ...stays]);
}

/** The owner writes again: what their Stop held back goes ahead of it. True when there was any. */
export function takeBackHeld(sessionId: string): boolean {
  const back = held.get(sessionId) ?? [];
  held.delete(sessionId);
  if (back.length > 0) queues.set(sessionId, [...back, ...queues.get(sessionId) ?? []]);
  return back.length > 0;
}

/** Whether any message waits, held back by a Stop or behind another turn too. */
export function hasMessageWaiting(sessionId: string): boolean { return messagesIn(sessionId).length > 0; }

/** The id of the message still waiting, held back by a Stop or not, that was sent under one of `ids`. */
export function queuedInjectId(sessionId: string, ids: readonly string[]): string | undefined {
  return allIn(sessionId).find((item) => (isTurn(item) ? [item.id ?? ""] : messageIdsOf(sentIdsOfInject(item))).some((id) => ids.includes(id)))?.id;
}

/**
 * The identical, un-drained message already waiting in this session's queue.
 * Used to drop a literal double-send — the user re-sends because the turn looks
 * hung — so the same text isn't queued, and answered, twice. Exact match on the
 * (already-trimmed) text; only the un-drained queue is consulted, so a message
 * the running turn has already drained can be sent again.
 */
export function queuedInjectWithText(sessionId: string, message: string): InjectItem | undefined {
  return messagesIn(sessionId).find(item => item.text === message);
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
  held.clear();
}

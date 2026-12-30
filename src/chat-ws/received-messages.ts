// Which messages the server has received, by the ids their senders gave them.
//
// A device that loses its link after it sent a message cannot tell whether it
// arrived. Two things answer that here:
//   - A message whose turn has not started yet (a compact holds the chat's
//     turns, or the turn's own summary is being made) is told of to everyone
//     looking at the chat, and again to a client that subscribes: it is here,
//     and waits. Until its turn started, nothing else named it.
//   - A message sent again under an id already received is not run again. The
//     sender hears once more what became of the first.
//
// An id is known from the moment its frame is read until its turn ended and the
// chat is saved; from then on the saved chat knows it. So a message that was
// refused, or taken back, can be sent again under its own id. Two kinds leave
// the saved chat nothing to know them by: one answered without a turn of its
// own (`messageAnswered`), and one whose turn a restart cut off, which its
// unfinished op names until the recovered turn is saved.

import type { WebSocket } from "ws";
import { answeredIn, isAnswered, noteAnswered } from "./answered-messages.js";
import { queuedEvent } from "./send-now-offer.js";
import { heldInjectIds, queuedInjectId } from "../agent-loop/inject-queue.js";
import { messageIdsOf, parseSentMessageIds, type SentMessageIds } from "../broker-transport/vendor/message-ids.js";
import { messageOnInterruptedTurn } from "../canonical-loop/public/interrupted-messages.js";
import { messageProvenance } from "../memory/session-message-provenance.js";
import { readRecentSessionMessages, sessionMessagesStamp } from "../ops/session-bridge.js";
import { ownerWrites } from "../session/turn-order.js";
import { isCompactionHeld } from "../session/compaction-hold.js";
import type { ServerEvent } from "../types.js";
import { sendFrame } from "./frames.js";

/** A turn is under way well within this. One that is not has something to wait
 *  for, and its message is told of. */
export const TOLD_WAITING_AFTER_MS = 1_000;
const MAX_IDS_PER_CHAT = 200;
/** Chats whose messages are in hand; the one that heard nothing longest goes first. */
export const MAX_CHATS_IN_HAND = 500;
const MAX_SAVED_CHATS_KNOWN = 100;

interface WaitingMessage { ids: string[]; event: ServerEvent; timer?: ReturnType<typeof setTimeout> }

/** Who follows a message sent twice: `event` hears what its turn says on its
 *  own transport, `over` that the turn ended or never came. */
interface MessageFollower { event(event: ServerEvent): void; over(): void }
/** `cameOver`: the socket it was sent on. `copyIds`: the ids of its double-sends, which were dropped: each fares as it does. */
interface MessageInHand { started: boolean; followers: Set<MessageFollower>; copyIds: string[]; cameOver?: WeakRef<WebSocket> }

const receivedIds = new Map<string, Map<string, MessageInHand>>();
const waitingMessages = new Map<string, WaitingMessage[]>();
/** The ids a saved chat holds, as of its file's stamp, so that a new message
 *  does not cost a read of the whole chat. */
const savedIdsKnown = new Map<string, { stamp: string; ids: ReadonlySet<string> }>();

function dropOldest(kept: { size: number; keys(): Iterator<string>; delete(key: string): boolean }, max: number): void {
  while (kept.size > max) kept.delete(kept.keys().next().value!);
}

/** Note a message as received. False when it was already: it must not run again. */
export function receiveMessage(sessionId: string, sent: SentMessageIds, ws?: WebSocket): boolean {
  const ids = messageIdsOf(sent);
  if (ids.length === 0) return true;
  if (isReceived(sessionId, ids)) return false;
  const known = receivedIds.get(sessionId) ?? new Map<string, MessageInHand>();
  receivedIds.delete(sessionId); // back in as the newest
  receivedIds.set(sessionId, known);
  const message = newInHand();
  if (ws) message.cameOver = new WeakRef(ws);
  for (const id of ids) known.set(id, message);
  if (known.size > MAX_IDS_PER_CHAT) forgetMessage(sessionId, [...known.keys()].slice(0, known.size - MAX_IDS_PER_CHAT));
  for (const chat of receivedIds.keys()) {
    if (receivedIds.size <= MAX_CHATS_IN_HAND) break;
    forgetMessage(chat, [...receivedIds.get(chat)!.keys()]);
  }
  return true;
}

const newInHand = (): MessageInHand => ({ started: false, followers: new Set(), copyIds: [] });

function isReceived(sessionId: string, ids: readonly string[]): boolean {
  return isInHand(sessionId, ids)
    || isAnswered(sessionId, ids)
    || ids.some((id) => savedIds(sessionId).has(id))
    || messageOnInterruptedTurn(sessionId, ids);
}

/** Whether a message under one of these ids is received and not saved with its chat yet. */
export function isInHand(sessionId: string, ids: readonly string[]): boolean {
  return ids.some((id) => receivedIds.get(sessionId)?.has(id));
}

function savedIds(sessionId: string): ReadonlySet<string> {
  const stamp = sessionMessagesStamp(sessionId);
  if (stamp === null) return new Set(); // never saved
  const known = savedIdsKnown.get(sessionId);
  if (known && known.stamp === stamp) return known.ids;
  const ids = new Set(readRecentSessionMessages(sessionId).flatMap((m) => messageIdsOf(messageProvenance(m)?.sentIds)));
  savedIdsKnown.delete(sessionId);
  if (stamp !== undefined) savedIdsKnown.set(sessionId, { stamp, ids });
  dropOldest(savedIdsKnown, MAX_SAVED_CHATS_KNOWN);
  return ids;
}

/** A message that came to nothing: its ids can be sent again. */
export function forgetMessage(sessionId: string, ids: readonly string[]): void {
  const known = receivedIds.get(sessionId);
  if (!known) return;
  endFollowing(sessionId, ids);
  for (const id of [...ids, ...copyIdsOf(sessionId, ids)]) known.delete(id);
  if (known.size === 0) receivedIds.delete(sessionId);
}

/**
 * A message answered with no turn of its own, which leaves the chat no row that
 * names it: a `/approve`, a spoken yes, a quick command. It is in hand no longer,
 * and sent again it is not done again.
 */
export function messageAnswered(sessionId: string, sent: SentMessageIds): void {
  const ids = messageIdsOf(sent);
  const copies = copyIdsOf(sessionId, ids);
  forgetMessage(sessionId, ids);
  noteAnswered(sessionId, [...ids, ...copies]);
}

/** Says to a chat's clients that a message answered so was taken in. No row will
 *  ever say it, and a phone calls what its desktop does not name "Not sent". It
 *  carries no words: a client that never had the message draws nothing for it. */
export function answeredEvents(sent: SentMessageIds): ServerEvent[] {
  return messageIdsOf(sent).map(takenIn);
}
const takenIn = (injectId: string): ServerEvent => ({ type: "inject_consumed", injectId });

/**
 * A double-send of a message still queued, which was dropped: it is received as
 * long as that one is, and can be sent again when that one came to nothing.
 */
export function messageIsCopy(sessionId: string, copy: SentMessageIds, original: SentMessageIds): void {
  const ids = messageIdsOf(copy);
  const originalIds = messageIdsOf(original);
  const known = receivedIds.get(sessionId);
  if (!known || originalIds.length === 0) return messageAnswered(sessionId, copy);
  const message = originalIds.map((id) => known.get(id)).find((m) => m !== undefined) ?? newInHand();
  for (const id of originalIds) known.set(id, message);
  for (const id of ids) known.set(id, message);
  message.copyIds.push(...ids);
}

function copyIdsOf(sessionId: string, ids: Iterable<string>): string[] {
  const known = receivedIds.get(sessionId);
  return [...ids].flatMap((id) => known?.get(id)?.copyIds ?? []);
}

/** Follow a message in hand until its turn is over. `state` says how far it is:
 *  not at its turn yet, its turn being prepared, or its turn running. Null when
 *  it is not in hand. */
export function followMessage(sessionId: string, id: string, follower: MessageFollower): { state(): "received" | "waits" | "runs"; stop(): void } | null {
  const message = receivedIds.get(sessionId)?.get(id);
  if (!message) return null;
  message.followers.add(follower);
  return {
    state: () => message.started ? "runs" : waitingMessages.get(sessionId)?.some((w) => w.ids.includes(id)) ? "waits" : "received",
    stop: () => { message.followers.delete(follower); },
  };
}

/** What a message's turn says on the sender's own transport, to those who follow it. */
export function tellFollowers(sessionId: string, sent: SentMessageIds, event: ServerEvent): void {
  for (const follower of followersOf(sessionId, messageIdsOf(sent))) follower.event(event);
}

function followersOf(sessionId: string, ids: readonly string[]): Set<MessageFollower> {
  return new Set(ids.flatMap((id) => [...receivedIds.get(sessionId)?.get(id)?.followers ?? []]));
}

function endFollowing(sessionId: string, ids: readonly string[]): void {
  for (const follower of followersOf(sessionId, ids)) follower.over();
  for (const id of ids) receivedIds.get(sessionId)?.get(id)?.followers.clear();
}

/**
 * The turn of this message is about to be prepared: until `messageStarted`, it
 * waits. `emit` reaches everyone looking at the chat.
 */
export function messageWaits(sessionId: string, message: SentMessageIds & { text: string; images: Array<{ name: string; url: string }> }, emit: (event: ServerEvent) => void): void {
  const sent = parseSentMessageIds(message);
  const ids = messageIdsOf(sent);
  if (ids.length === 0) return;
  const waiting: WaitingMessage = { ids, event: waitingEvent(sent, message) };
  waitingMessages.set(sessionId, [...(waitingMessages.get(sessionId) ?? []), waiting]);
  const tell = () => emit(waiting.event);
  if (isCompactionHeld(sessionId)) tell();
  else {
    waiting.timer = setTimeout(tell, TOLD_WAITING_AFTER_MS);
    waiting.timer.unref?.();
  }
}

/** What says that a message is here: the event its turn will start with, or, for
 *  one sent as an `inject`, whose turn names no id, the event that took it. */
function waitingEvent(sent: SentMessageIds, { text, images }: { text: string; images: Array<{ name: string; url: string }> }): ServerEvent {
  const { clientMessageId, injectId, joinedMessageIds } = sent;
  if (clientMessageId === undefined && joinedMessageIds === undefined && injectId !== undefined) return { type: "inject_consumed", injectId, message: text };
  return {
    type: "user_message",
    text,
    ...(images.length > 0 ? { images } : {}),
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    ...(joinedMessageIds !== undefined ? { joinedMessageIds } : {}),
  };
}

/** The message's turn holds the chat now: it waits no longer. */
export function messageStarted(sessionId: string, sent: SentMessageIds): void {
  const ids = messageIdsOf(sent);
  for (const id of ids) {
    const message = receivedIds.get(sessionId)?.get(id);
    if (message) message.started = true;
  }
  waitsNoLonger(sessionId, ids);
}

function waitsNoLonger(sessionId: string, ids: readonly string[]): void {
  const left = (waitingMessages.get(sessionId) ?? []).filter((w) => {
    if (!w.ids.some((id) => ids.includes(id))) return true;
    clearTimeout(w.timer);
    return false;
  });
  if (left.length > 0) waitingMessages.set(sessionId, left);
  else waitingMessages.delete(sessionId);
}

/** The message's turn is over. Once the chat is saved, it knows the messages it
 *  kept, this one and those taken in while it ran. */
export async function messageTurnEnded(sessionId: string, sent: SentMessageIds, saved: () => Promise<unknown>): Promise<void> {
  const ids = messageIdsOf(sent);
  waitsNoLonger(sessionId, ids);
  endFollowing(sessionId, ids);
  if (!receivedIds.has(sessionId)) return;
  try { await saved(); } catch { return; /* not saved: still known here only */ }
  const kept = savedIds(sessionId);
  noteAnswered(sessionId, copyIdsOf(sessionId, kept)); // the chat names the first copy only
  forgetMessage(sessionId, [...ids, ...kept]);
}

/** The first id of each message that waits, for the snapshot's list of what runs. */
export const waitingMessageIds = (sessionId: string): string[] => (waitingMessages.get(sessionId) ?? []).map((w) => w.ids[0]);

/** Tell a client that just subscribed of the messages that wait, and of those
 *  answered with no row, which the chat it reads cannot tell it of. */
export function replayWaitingMessages(ws: WebSocket, sessionId: string): void {
  for (const { event } of waitingMessages.get(sessionId) ?? []) sendFrame(ws, { type: "event", sessionId, event, _replay: true });
  for (const id of answeredIn(sessionId)) sendFrame(ws, { type: "event", sessionId, event: takenIn(id), _replay: true });
}

/** Tell the sender of a message received before what became of it. One their Stop
 *  held back is wanted after all when they send it again: over the socket it came
 *  on, since a client that sends what it is unsure of by itself does so over a new one. */
export function answerRepeated(ws: WebSocket, sessionId: string, sent: SentMessageIds): void {
  const ids = messageIdsOf(sent);
  const known = receivedIds.get(sessionId);
  const held = heldInjectIds(sessionId).includes(queuedInjectId(sessionId, ids) ?? "");
  if (held && ids.some((id) => known?.get(id)?.cameOver?.deref() === ws)) ownerWrites(sessionId);
  const waiting = (waitingMessages.get(sessionId) ?? []).find((w) => w.ids.some((id) => ids.includes(id)));
  const queued = queuedInjectId(sessionId, ids);
  const event: ServerEvent = waiting ? waiting.event
    : queued !== undefined ? queuedEvent(sessionId, queued)
    : sent.clientMessageId !== undefined ? { type: "message_accepted", clientMessageId: sent.clientMessageId }
    : { type: "inject_consumed", injectId: ids[0] };
  sendFrame(ws, { type: "event", sessionId, event });
  if (event.type === "message_accepted" && isAnswered(sessionId, ids)) for (const taken of answeredEvents(sent)) sendFrame(ws, { type: "event", sessionId, event: taken });
}

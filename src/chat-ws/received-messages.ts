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
// refused, or taken back, can be sent again under its own id.

import type { WebSocket } from "ws";
import { queuedInjectId } from "../agent-loop/inject-queue.js";
import { messageIdsOf, parseSentMessageIds, type SentMessageIds } from "../broker-transport/vendor/message-ids.js";
import { messageProvenance } from "../memory/session-message-provenance.js";
import { readRecentSessionMessages } from "../ops/session-bridge.js";
import { isCompactionHeld } from "../session/compaction-hold.js";
import type { ServerEvent } from "../types.js";
import { sendFrame } from "./frames.js";

/** A turn is under way well within this. One that is not has something to wait
 *  for, and its message is told of. */
export const TOLD_WAITING_AFTER_MS = 1_000;
const MAX_IDS_PER_CHAT = 200;

interface WaitingMessage { ids: string[]; event: ServerEvent; timer?: ReturnType<typeof setTimeout> }

const receivedIds = new Map<string, Set<string>>();
const waitingMessages = new Map<string, WaitingMessage[]>();

/** Note a message as received. False when it was already: it must not run again. */
export function receiveMessage(sessionId: string, sent: SentMessageIds): boolean {
  const ids = messageIdsOf(sent);
  if (ids.length === 0) return true;
  if (isReceived(sessionId, ids)) return false;
  const known = receivedIds.get(sessionId) ?? new Set<string>();
  for (const id of ids) known.add(id);
  for (const id of known) if (known.size > MAX_IDS_PER_CHAT) known.delete(id);
  receivedIds.set(sessionId, known);
  return true;
}

function isReceived(sessionId: string, ids: readonly string[]): boolean {
  return isInHand(sessionId, ids) || savedIds(sessionId).some((id) => ids.includes(id));
}

/** Whether a message under one of these ids is received and not saved with its chat yet. */
export function isInHand(sessionId: string, ids: readonly string[]): boolean {
  return ids.some((id) => receivedIds.get(sessionId)?.has(id));
}

const savedIds = (sessionId: string): string[] =>
  readRecentSessionMessages(sessionId).flatMap((m) => messageIdsOf(messageProvenance(m)?.sentIds));

/** A message that came to nothing: its ids can be sent again. */
export function forgetMessage(sessionId: string, ids: readonly string[]): void {
  const known = receivedIds.get(sessionId);
  if (!known) return;
  for (const id of ids) known.delete(id);
  if (known.size === 0) receivedIds.delete(sessionId);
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

/** The message's turn holds the chat now, or ended without: it waits no longer. */
export function messageStarted(sessionId: string, sent: SentMessageIds): void {
  const ids = messageIdsOf(sent);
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
  messageStarted(sessionId, sent);
  if (!receivedIds.has(sessionId)) return;
  try { await saved(); } catch { return; /* not saved: still known here only */ }
  forgetMessage(sessionId, [...messageIdsOf(sent), ...savedIds(sessionId)]);
}

/** The first id of each message that waits, for the snapshot's list of what runs. */
export const waitingMessageIds = (sessionId: string): string[] => (waitingMessages.get(sessionId) ?? []).map((w) => w.ids[0]);

/** Tell a client that just subscribed of the messages that wait. */
export function replayWaitingMessages(ws: WebSocket, sessionId: string): void {
  for (const { event } of waitingMessages.get(sessionId) ?? []) sendFrame(ws, { type: "event", sessionId, event, _replay: true });
}

/** Tell the sender of a message received before what became of it. */
export function answerRepeated(ws: WebSocket, sessionId: string, sent: SentMessageIds): void {
  const ids = messageIdsOf(sent);
  const waiting = (waitingMessages.get(sessionId) ?? []).find((w) => w.ids.some((id) => ids.includes(id)));
  const queued = queuedInjectId(sessionId, ids);
  const event: ServerEvent = waiting ? waiting.event
    : queued !== undefined ? { type: "inject_queued", injectId: queued }
    : sent.clientMessageId !== undefined ? { type: "message_accepted", clientMessageId: sent.clientMessageId }
    : { type: "inject_consumed", injectId: ids[0] };
  sendFrame(ws, { type: "event", sessionId, event });
}

// The id a device gives a message it sends, so that it knows the message again wherever
// the desktop shows it back: on the `user_message` event, live or replayed (chat.ts),
// and on the message's row in the chat's history (GET /api/sessions/<id>). Without one a
// device that sends while it reads the history can only compare words and times, which
// shows a message twice or loses a repeated "continue".
//
// Every id is optional: an older phone sends none, an older desktop returns none. It is
// about the message, never part of it: the desktop does not give it to the model.

import { asRecord } from "./guards.js";

/** What a message's id may be: a UUID, or a short token of the client's own. */
export const CLIENT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/** `value` when it is a message id, else undefined. A frame or row whose id is not one
 *  is read as if it had none: the message itself is never refused for it. */
export function parseClientMessageId(value: unknown): string | undefined {
  return typeof value === "string" && CLIENT_MESSAGE_ID_PATTERN.test(value) ? value : undefined;
}

/** The most ids `joinedMessageIds` may list. */
export const JOINED_MESSAGE_IDS_MAX = 50;

/** The ids a user message was sent under, as its history row and its `user_message`
 *  event carry them.
 *  `clientMessageId` is the one on its `chat` frame and `injectId` the one on its
 *  `inject` frame. A `chat` frame taken into a turn already running has both, with the
 *  same value, because the inject events follow it by its `clientMessageId`.
 *
 *  `joinedMessageIds`: messages still waiting when a turn ended are joined into one, which
 *  starts the next turn. That one message has neither id of its own; it lists, in the order
 *  they were sent, the ids of the messages it stands for. */
export type SentMessageIds = { clientMessageId?: string; injectId?: string; joinedMessageIds?: string[] };

/** The ids on a history row or a `user_message` event; one that is missing or malformed is
 *  left out. So is a malformed entry of `joinedMessageIds`, a repeated one, and any past the
 *  cap; the rest of the list still counts. A list with nothing left is absent. */
export function parseSentMessageIds(row: unknown): SentMessageIds {
  const r = asRecord(row);
  const clientMessageId = parseClientMessageId(r?.clientMessageId);
  const injectId = parseClientMessageId(r?.injectId);
  const joined = Array.isArray(r?.joinedMessageIds) ? r.joinedMessageIds : [];
  const joinedMessageIds = [...new Set(joined.map(parseClientMessageId).filter((id) => id !== undefined))].slice(0, JOINED_MESSAGE_IDS_MAX);
  return {
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    ...(injectId !== undefined ? { injectId } : {}),
    ...(joinedMessageIds.length > 0 ? { joinedMessageIds } : {}),
  };
}

/** Every id this row or event stands for, once each: a device that sent a message under any
 *  of them shows this in its place. Empty when it has none. */
export function messageIdsOf(row: unknown): string[] {
  const { clientMessageId, injectId, joinedMessageIds = [] } = parseSentMessageIds(row);
  return [...new Set([clientMessageId, injectId, ...joinedMessageIds].filter((id) => id !== undefined))];
}

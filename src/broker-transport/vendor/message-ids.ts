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

/** The ids a user message was sent under, as its history row carries them.
 *  `clientMessageId` is the one on its `chat` frame and `injectId` the one on its
 *  `inject` frame. A `chat` frame taken into a turn already running has both, with the
 *  same value, because the inject events follow it by its `clientMessageId`. */
export type SentMessageIds = { clientMessageId?: string; injectId?: string };

/** The ids on a history row; one that is missing or malformed is left out. */
export function parseSentMessageIds(row: unknown): SentMessageIds {
  const r = asRecord(row);
  const clientMessageId = parseClientMessageId(r?.clientMessageId);
  const injectId = parseClientMessageId(r?.injectId);
  return {
    ...(clientMessageId !== undefined ? { clientMessageId } : {}),
    ...(injectId !== undefined ? { injectId } : {}),
  };
}

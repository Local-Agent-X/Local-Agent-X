/**
 * POST /api/chat of a message received before: the page tries again under the
 * same id when its connection broke (public/js/chat-send-http.js). The message
 * is not run twice. The page is told it was taken, and, while its turn runs,
 * gets the reply so far and the rest of it.
 */
import { activeChats } from "../../chat-ws/state.js";
import { isInHand } from "../../chat-ws/received-messages.js";
import { subscribeSessionEvents } from "../../chat-ws/session-event-observers.js";
import type { ServerEvent } from "../../types.js";

/** `closed` settles when the page is gone. */
export async function followRepeatedMessage(sessionId: string, clientMessageId: string, sink: (event: ServerEvent) => void, closed: Promise<void>): Promise<void> {
  sink({ type: "message_accepted", clientMessageId });
  if (!isInHand(sessionId, [clientMessageId])) return;
  const chat = activeChats.get(sessionId);
  // Over, and being saved: the chat holds the reply when the page reads it next.
  if (chat?.done) return;
  let stopFollowing = () => {};
  const ended = new Promise<void>((resolve) => {
    stopFollowing = subscribeSessionEvents(sessionId, (event) => {
      sink(event);
      if (event.type === "done") resolve();
    });
  });
  if (chat?.sawStream) sink({ type: "stream", replace: true, text: chat.streamText });
  await Promise.race([ended, closed]);
  stopFollowing();
}

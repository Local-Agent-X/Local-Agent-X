/**
 * POST /api/chat of a message received before: the page tries again under the
 * same id when its connection broke (public/js/chat-send-http.js). The message
 * is not run twice. The page is told it was taken, and gets the reply so far and
 * the rest of it, until the message's turn is over, or ended before it began.
 */
import { activeChats } from "../../chat-ws/state.js";
import { followMessage } from "../../chat-ws/received-messages.js";
import { subscribeSessionEvents } from "../../chat-ws/session-event-observers.js";
import type { ServerEvent } from "../../types.js";

/** `closed` settles when the page is gone. */
export async function followRepeatedMessage(sessionId: string, clientMessageId: string, sink: (event: ServerEvent) => void, closed: Promise<void>): Promise<void> {
  sink({ type: "message_accepted", clientMessageId });
  let end = () => {};
  const over = new Promise<void>((resolve) => { end = resolve; });
  const hear = (event: ServerEvent) => {
    if (event.type === "message_accepted" && event.clientMessageId === clientMessageId) return; // said above
    sink(event);
    if (event.type === "done") end();
  };
  // Until its turn holds the chat, the turn speaks on its first sender's connection.
  const message = followMessage(sessionId, clientMessageId, { event: (event) => { if (message?.state() === "waits") hear(event); }, over: end });
  if (!message) return;
  const chat = activeChats.get(sessionId);
  // Its turn is over, and being saved: the chat holds the reply when the page reads it next.
  if (message.state() === "runs" && chat?.done) return message.stop();
  const stopFollowing = subscribeSessionEvents(sessionId, (event) => {
    // While it waits, a turn that runs is an earlier message's.
    if (message.state() === "waits" && activeChats.get(sessionId)?.done === false) return;
    hear(event);
  });
  if (message.state() !== "waits" && chat?.done === false && chat.sawStream) sink({ type: "stream", replace: true, text: chat.streamText });
  await Promise.race([over, closed]);
  stopFollowing();
  message.stop();
}

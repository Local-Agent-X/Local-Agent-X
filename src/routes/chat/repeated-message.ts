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

/** Whether the chat's running turn said this. An error or an end can also be of a
 *  message whose turn never started; the running turn's own is kept for replay first. */
function saidByRunningTurn(sessionId: string, event: ServerEvent): boolean {
  const chat = activeChats.get(sessionId);
  if (!chat || chat.done) return false;
  return (event.type !== "error" && event.type !== "done") || chat.events.at(-1)?.type === event.type;
}

/** `closed` settles when the page is gone. */
export async function followRepeatedMessage(sessionId: string, clientMessageId: string, sink: (event: ServerEvent) => void, closed: Promise<void>): Promise<void> {
  sink({ type: "message_accepted", clientMessageId });
  let end = () => {};
  const over = new Promise<void>((resolve) => { end = resolve; });
  let lastError: string | undefined;
  const hear = (event: ServerEvent) => {
    if (event.type === "message_accepted" && event.clientMessageId === clientMessageId) return; // said above
    if (event.type === "error") {
      if (event.message === lastError) return; // a running turn's comes both ways
      lastError = event.message;
    }
    sink(event);
    if (event.type === "done") end();
  };
  // Until its turn holds the chat, only the turn itself can say what is its own.
  const message = followMessage(sessionId, clientMessageId, { event: (event) => { if (message?.state() !== "runs" || event.type === "error") hear(event); }, over: end });
  if (!message) return;
  const chat = activeChats.get(sessionId);
  // Its turn is over, and being saved: the chat holds the reply when the page reads it next.
  if (message.state() === "runs" && chat?.done) return message.stop();
  const stopFollowing = subscribeSessionEvents(sessionId, (event) => {
    // While it waits, what the chat hears is of other messages.
    if (message.state() !== "waits" && saidByRunningTurn(sessionId, event)) hear(event);
  });
  if (message.state() !== "waits" && chat?.done === false && chat.sawStream) sink({ type: "stream", replace: true, text: chat.streamText });
  await Promise.race([over, closed]);
  stopFollowing();
  message.stop();
}

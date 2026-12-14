// The page's word that the server took its message (`message_accepted`,
// types/server-events.ts): one helper for every path that takes a message (a
// turn, a room, `/approve`, a delegation), kept apart from the turn's event
// wiring so the paths that answer outside a turn need nothing else of it.

import type { ServerEvent } from "../../../types.js";

/** Tells the page that sent `clientMessageId` that the server took it: on the
 *  turn's own transport (`sinks`, the SSE sink when there is one) and the chat
 *  socket. Returns a function that sends it the first time it is called and
 *  never again, so it can stand in front of every event the message causes. */
export function acceptanceOnce(
  clientMessageId: string | undefined,
  sinks: ReadonlyArray<((event: ServerEvent) => void) | null | undefined>,
): () => void {
  let sent = !clientMessageId;
  return () => {
    if (sent) return;
    sent = true;
    const event: ServerEvent = { type: "message_accepted", clientMessageId: clientMessageId! };
    for (const sink of sinks) if (sink) sink(event);
  };
}

/**
 * Which queued messages can be sent now, and how a client is told. Only one the
 * running turn is to read: ending its step does nothing for a message that
 * waits for a turn of its own, or behind a turn the owner stopped.
 */
import type { WebSocket } from "ws";
import { injectIdsToRead } from "../agent-loop/inject-queue.js";
import { listOpsForSession } from "../ops/session-bridge.js";
import { isStopping } from "../session/turn-lock.js";
import { drainsQueue } from "../session/turn-order.js";
import type { ServerEvent } from "../types.js";
import { sendFrame } from "./frames.js";

/** The queued messages the running turn reads at its next step, oldest first. */
export function sendableNow(sessionId: string): string[] {
  if (isStopping(sessionId) || !listOpsForSession(sessionId).some(drainsQueue)) return [];
  return injectIdsToRead(sessionId);
}

/** The word that a message is queued. */
export function queuedEvent(sessionId: string, injectId: string): ServerEvent {
  return { type: "inject_queued", injectId, ...(sendableNow(sessionId).includes(injectId) ? { canSendNow: true } : {}) };
}

/** Offer them again to a client that just subscribed: it keeps no offer over a new link. */
export function replaySendNowOffers(ws: WebSocket, sessionId: string): void {
  for (const injectId of sendableNow(sessionId)) {
    sendFrame(ws, { type: "event", sessionId, event: { type: "inject_queued", injectId, canSendNow: true }, _replay: true });
  }
}

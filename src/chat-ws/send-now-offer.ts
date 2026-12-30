/**
 * Which waiting messages can be sent now, and how a client is told: one the
 * running turn is to read, by ending its step, and one the owner's Stop held
 * back, by starting it. Not one that waits for a turn of its own, which it gets
 * without a word from anyone.
 */
import type { WebSocket } from "ws";
import { heldInjectIds, injectIdsToRead } from "../agent-loop/inject-queue.js";
import { listOpsForSession } from "../ops/session-bridge.js";
import { isStopping } from "../session/turn-lock.js";
import { drainsQueue } from "../session/turn-order.js";
import type { ServerEvent } from "../types.js";
import { sendFrame } from "./frames.js";

/** The word that a held or queued message can be sent now. */
const offer = (injectId: string): ServerEvent => ({ type: "inject_queued", injectId, canSendNow: true });

/** Every message that can be sent now, in the order they are read in. */
const offered = (sessionId: string): string[] => [...heldInjectIds(sessionId), ...sendableNow(sessionId)];

/** Offers of what a Stop held back. */
export const heldOffers = (sessionId: string): ServerEvent[] => heldInjectIds(sessionId).map(offer);

/** After `event`, what a client must be told again. It lets go of every offer at
 *  a turn's end, and at an "error", which a turn that goes on sends too (its
 *  provider is tried again); what still waits is still to be sent now. */
export function offersAfter(sessionId: string, event: ServerEvent): ServerEvent[] {
  return event.type === "done" || event.type === "stopped" || event.type === "error" ? offered(sessionId).map(offer) : [];
}

/** The queued messages the running turn reads at its next step, oldest first. */
export function sendableNow(sessionId: string): string[] {
  if (isStopping(sessionId) || !listOpsForSession(sessionId).some(drainsQueue)) return [];
  return injectIdsToRead(sessionId);
}

/** The word that a message is queued. */
export function queuedEvent(sessionId: string, injectId: string): ServerEvent {
  return { type: "inject_queued", injectId, ...(offered(sessionId).includes(injectId) ? { canSendNow: true } : {}) };
}

/** Offer them again to a client that just subscribed: it keeps no offer over a
 *  new link. After its snapshot, which with nothing running takes offers back. */
export function replaySendNowOffers(ws: WebSocket, sessionId: string): void {
  for (const injectId of offered(sessionId)) {
    sendFrame(ws, { type: "event", sessionId, event: offer(injectId), _replay: true });
  }
}

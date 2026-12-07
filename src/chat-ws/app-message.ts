/**
 * Sending a chat a message from the app, not the user, so its agent takes a
 * turn on something that happened while nobody typed: a background op ended
 * (ops/op-report-wake.ts), a verification check the user completed
 * (tools/browser-tools/human-check-handoff.ts).
 *
 * A chat only runs when it gets a message. The turn runs through the chat
 * handler a typed message uses, so it streams to anyone viewing that chat and
 * passes every gate. A turn already running is waited out. The message is
 * composed when it is sent, not when it was asked for, so a caller can say
 * "nothing to send any more" (null) when a user turn already covered it.
 */
import { getChatHandler } from "./chat-handler.js";
import { hasActiveTurn, onTurnRelease } from "../session/turn-lock.js";
import { isSyntheticSessionId } from "../memory/synthetic-sessions.js";
import { chatCoolDownLeftMs } from "../rate-limit-line.js";
import { createLogger } from "../logger.js";

const logger = createLogger("chat-ws.app-message");

/** A chat with a user behind it: never a background job's session (dream-,
 *  cron-, mail-watch-, ...), a sub-agent's, or a worker op's own, which its
 *  parent hears of through op_wait / op_status. Only these get app messages. */
export function isUserChat(sessionId: string): boolean {
  return !!sessionId && !isSyntheticSessionId(sessionId) && !sessionId.startsWith("agent-") && !sessionId.startsWith("op_") && sessionId !== "default";
}

/** Compose and send once `sessionId` has no turn running. Returns false when
 *  there is no chat handler (no server), so the caller can fall back.
 *  `onEnded` is called when the turn the message started has ended, or at
 *  once when nothing was sent. */
export function sendAppMessageWhenIdle(sessionId: string, compose: () => string | null, onEnded?: () => void): boolean {
  const handler = getChatHandler();
  if (!handler) return false;
  if (hasActiveTurn(sessionId)) {
    // Deferred one macrotask: the release callbacks run while the turn still
    // holds the slot, so a re-check made inside one saw the turn as running and
    // hooked a release that had already fired. Every message asked for during
    // a turn was lost that way (a build decision then waited out its ten
    // minutes unanswered). Same deferral as the inject router's.
    onTurnRelease(sessionId, () => { setImmediate(() => sendAppMessageWhenIdle(sessionId, compose, onEnded)); });
    return true;
  }
  // The chat's model is refusing with a rate limit: a turn now would fail at
  // once and leave an error in the chat. A build posted one per chunk it lost
  // to the limit, every 30 minutes for hours (2026-12-07). Sent when it lifts.
  const coolDownMs = chatCoolDownLeftMs(sessionId);
  if (coolDownMs > 0) {
    setTimeout(() => sendAppMessageWhenIdle(sessionId, compose, onEnded), coolDownMs);
    return true;
  }
  const message = compose();
  if (message === null) { onEnded?.(); return true; }
  void Promise.resolve(handler(sessionId, message, [], { channel: "web" }))
    .catch((e) => logger.warn(`app message to ${sessionId} failed: ${(e as Error).message}`))
    .finally(() => onEnded?.());
  return true;
}

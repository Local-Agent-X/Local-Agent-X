/**
 * Send now: the owner wants a message that waits for the agent's next step read
 * at once, so the step it is on is ended (agent-loop/step-interrupt.ts). It is
 * no Stop: the turn goes on, and its next step reads the message. For one their
 * Stop held back it is their word to go on: it starts as their own turn, with
 * all that was held (session/turn-order.ts ownerWrites).
 *
 * The frame, `{ type: "send_now", sessionId, injectId }`, is read here alone. It
 * comes over the owner's own chat socket or their paired phone's, the only ones
 * the message router serves (server/ws-operator-auth.ts). Every client of the
 * chat hears the answer; `inject_consumed` stays the one word that a message was
 * read.
 */
import { interruptStep } from "../agent-loop/step-interrupt.js";
import { heldInjectIds, injectIdsToRead, queuedInjectId } from "../agent-loop/inject-queue.js";
import { getApprovalManager } from "../approval-manager.js";
import { createLogger } from "../logger.js";
import { listOpsForSession } from "../ops/session-bridge.js";
import { hasActiveTurn, isStopping } from "../session/turn-lock.js";
import { ownerWrites } from "../session/turn-order.js";
import { broadcastToSession } from "./broadcast.js";
import { sendParkedTurnsNow } from "./inject-router.js";
import { sendableNow } from "./send-now-offer.js";

const logger = createLogger("chat-ws");
/** The most of a step's words a client shows. */
const STEP_NAME_MAX = 60;

export function handleSendNow(sessionId: string, injectId: unknown): void {
  if (typeof injectId !== "string" || !injectId) return;
  if (queuedInjectId(sessionId, [injectId]) === undefined) {
    return broadcastToSession(sessionId, { type: "send_now_result", injectId, state: "gone" });
  }
  if (heldInjectIds(sessionId).includes(injectId)) {
    ownerWrites(sessionId);
    if (!hasActiveTurn(sessionId) || isStopping(sessionId)) {
      logger.info(`[ws-chat] send now sess=${sessionId} id=${injectId.slice(0, 8)} held back until now`);
      return broadcastToSession(sessionId, { type: "send_now_result", injectId, state: "interrupting" });
    }
  }
  // Queued, but no step runs: the turn that reads it is about to begin, unless
  // another waits before it.
  if (!sendableNow(sessionId).includes(injectId)) {
    const isNext = injectIdsToRead(sessionId).includes(injectId);
    return broadcastToSession(sessionId, { type: "send_now_result", injectId, state: isNext ? "interrupting" : "after_step" });
  }
  // A call waiting on a card was answered in words, as when a message comes.
  getApprovalManager().denyPendingForSession(sessionId);
  const mustFinish = interruptStep(sessionId);
  const step = mustFinish.find((what) => what !== "")?.slice(0, STEP_NAME_MAX);
  sendParkedTurnsNow(listOpsForSession(sessionId));
  logger.info(`[ws-chat] send now sess=${sessionId} id=${injectId.slice(0, 8)} ${mustFinish.length > 0 ? `after ${step ?? "the step"}` : "step interrupted"}`);
  broadcastToSession(sessionId, mustFinish.length > 0
    ? { type: "send_now_result", injectId, state: "after_step", ...(step ? { step } : {}) }
    : { type: "send_now_result", injectId, state: "interrupting" });
}

/**
 * Send now: the owner wants a message that waits for the agent's next step read
 * at once, so the step it is on is ended (agent-loop/step-interrupt.ts). It is
 * no Stop: the turn goes on, and its next step reads the message.
 *
 * The frame, `{ type: "send_now", sessionId, injectId }`, is read here alone. It
 * comes over the owner's own chat socket or their paired phone's, the only ones
 * the message router serves (server/ws-operator-auth.ts). Every client of the
 * chat hears the answer; `inject_consumed` stays the one word that a message was
 * read.
 */
import { interruptStep } from "../agent-loop/step-interrupt.js";
import { queuedInjectId } from "../agent-loop/inject-queue.js";
import { getApprovalManager } from "../approval-manager.js";
import { createLogger } from "../logger.js";
import { listOpsForSession } from "../ops/session-bridge.js";
import { broadcastToSession } from "./broadcast.js";
import { sendParkedTurnsNow } from "./inject-router.js";
import { sendableNow } from "./send-now-offer.js";

const logger = createLogger("chat-ws");
/** The most of a step's name a client shows. */
const STEP_NAME_MAX = 60;

export function handleSendNow(sessionId: string, injectId: unknown): void {
  if (typeof injectId !== "string" || !injectId) return;
  if (queuedInjectId(sessionId, [injectId]) === undefined) {
    return broadcastToSession(sessionId, { type: "send_now_result", injectId, state: "gone" });
  }
  // Queued, but the turn that reads it has not begun or is ending: nothing to end.
  if (!sendableNow(sessionId).includes(injectId)) {
    return broadcastToSession(sessionId, { type: "send_now_result", injectId, state: "after_step" });
  }
  // A call waiting on a card was answered in words, as when a message comes.
  getApprovalManager().denyPendingForSession(sessionId);
  const [mustFinish] = interruptStep(sessionId);
  sendParkedTurnsNow(listOpsForSession(sessionId));
  logger.info(`[ws-chat] send now sess=${sessionId} id=${injectId.slice(0, 8)} ${mustFinish ? `after ${mustFinish}` : "step interrupted"}`);
  broadcastToSession(sessionId, mustFinish
    ? { type: "send_now_result", injectId, state: "after_step", step: mustFinish.slice(0, STEP_NAME_MAX) }
    : { type: "send_now_result", injectId, state: "interrupting" });
}

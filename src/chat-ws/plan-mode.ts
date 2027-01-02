/**
 * The user turns plan mode on or off for a chat: the Plan chip's frame
 * (message-router.ts) and the chat's permission picker
 * (routes/settings/chat-profile.ts). Turning it off is the user's approval, so
 * it also lifts a plan mode the model entered by itself (tools/plan-tools.ts).
 */
import { createLogger } from "../logger.js";
import { setEnforcedPlanMode } from "../canonical-loop/public/plan-ledger.js";
import { clearSoftPlanMode } from "../tools/plan-tools.js";
import { broadcastToSession } from "./broadcast.js";

const logger = createLogger("chat-ws.plan-mode");

export function userSetPlanMode(sessionId: string, enabled: boolean): void {
  const changed = setEnforcedPlanMode(sessionId, enabled);
  if (!enabled) clearSoftPlanMode(sessionId);
  if (changed) logger.info(`[ws-chat] enforced plan mode ${enabled ? "ON" : "OFF (user approval)"} sess=${sessionId}`);
  broadcastToSession(sessionId, { type: "plan_mode_changed", enforced: enabled });
}

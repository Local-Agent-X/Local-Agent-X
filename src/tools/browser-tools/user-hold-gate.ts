/**
 * The agent's browser call while the owner has the browser by hand
 * (browser/live-view/user-hold.ts): it waits a moment, since most turns at it
 * are a click or two, and is then refused. A chat that was refused carries on
 * by itself when the owner hands the browser back.
 */
import type { ToolResult } from "../../types.js";
import { onHandedBack, waitForAgentTurn } from "../../browser/live-view/user-hold.js";
import { isUserChat, sendAppMessageWhenIdle } from "../../chat-ws/app-message.js";
import { noteIsNotTheirYes } from "../../harness-text.js";
import { blocked, tryLater } from "../result-helpers.js";

/** Well inside the browser tool's own time limit. */
export const WAIT_FOR_OWNER_MS = 8_000;

export const RESUME_AFTER_HOLD = "(Sent by the app, not typed by the user: the user has finished in the browser and handed it back to you.)\n"
  + "Look at the browser page as it is now and carry on with what the user asked. If nothing was left to do there, say so in one line. " + noteIsNotTheirYes("either");

export async function userHoldBlock(sessionId: string, waitMs = WAIT_FOR_OWNER_MS): Promise<ToolResult | null> {
  if (await waitForAgentTurn(sessionId, waitMs)) return null;
  const resumes = isUserChat(sessionId);
  if (resumes) onHandedBack(sessionId, sessionId, () => sendAppMessageWhenIdle(sessionId, () => RESUME_AFTER_HOLD));
  return tryLater(blocked("The user is using the browser themselves right now (signing in, or doing a step by hand), so this did not run.", {
    layer: "browser-held-by-user",
    browserStatus: "held-by-user",
    recovery: resumes
      ? "Do not retry or poll. Tell the user in one line that you'll continue when they press Hand back, then end your turn: the app tells you when they have."
      : "Do the parts that need no browser, then try once more.",
  }), "You have the browser yourself. Try again once you have handed it back.");
}

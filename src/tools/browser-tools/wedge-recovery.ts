/**
 * An action that hung: the wedged session is recovered so the NEXT call works,
 * and what the agent is told of it. The race itself is wedge-deadline.ts, the
 * recovery instance.ts `resetWedgedBrowser`.
 */
import type { ToolResult } from "../../types.js";
import { resetWedgedBrowser } from "../../browser/index.js";
import type { WedgeRecoveryOutcome } from "../../browser/index.js";
import { createLogger } from "../../logger.js";
import { raceWedgeDeadline, WEDGED } from "./wedge-deadline.js";

// Names the action that wedged. Without it the circuit-breaker FAIL only says
// "an action hung" — which action is left to inference. The destructive part is
// the force-kill, so knowing whether it was click_text / evaluate / act / a scan
// is what tells you where the next unbounded operation to cap lives.
const log = createLogger("browser.wedge");

/** Wedge outcome → what the agent is told. Honest about what survived: an
 *  in-place recovery keeps the tab and page; a recreated view reloads its last
 *  page on the next action; a CDP reset opens a fresh Chrome. All three end
 *  the same way — the action never completed, so retry it. */
function wedgeRecoveryMessage(outcome: WedgeRecoveryOutcome): string {
  switch (outcome) {
    case "recovered-in-place":
      return (
        "The browser hung on that action, but the page is still responsive — the browser " +
        "recovered in place (same tab, same page). The action did not complete; simply retry it."
      );
    case "view-recreated":
      return (
        "The browser view stopped responding and was recreated; it will reload its last page " +
        "on your next browser action. The action did not complete — retry it."
      );
    case "cdp-reset":
      return (
        "The browser stopped responding and its session was reset. The action did not " +
        "complete — retry it and a fresh browser will open."
      );
    case "emulated-context-reset":
      return (
        "The private emulated context stopped responding and was dropped; the emulation profile is " +
        "still installed, so the next action mints a fresh emulated context (again with no cookies or " +
        "logins) and the user's in-app window was not touched. The action did not complete — retry it. " +
        "If the retry hangs the same way, the shared Chrome process itself is wedged rather than the " +
        "context: run browser {action:\"emulate\", device:\"desktop\"} to leave emulation and go back to " +
        "the in-app view."
      );
  }
}

/**
 * In-process hang recovery: fires just under the per-tool browser timeout
 * (tool-timeout.ts) and recovers the wedged session — instead of the outer
 * timeout abandoning the call and leaving the wedged session to be reused until
 * LAX restarts.
 */
export async function endWedge(action: string, sessionId: string, deadlineMs: number, work: Promise<ToolResult>): Promise<{ hung: false; result: ToolResult } | { hung: true; message: string }> {
  let recovery: Promise<WedgeRecoveryOutcome> | undefined;
  const done = await raceWedgeDeadline(work, deadlineMs, () => { recovery = resetWedgedBrowser(sessionId); });
  if (done !== WEDGED) return { hung: false, result: done };
  // raceWedgeDeadline invoked the reset callback before returning WEDGED, so
  // `recovery` is set; await it so the next action (the per-session lock
  // releases when we return) sees settled state.
  const outcome = await recovery!;
  log.warn(`action '${action}' hung past ${deadlineMs}ms — wedge recovery: ${outcome}`);
  return { hung: true, message: wedgeRecoveryMessage(outcome) };
}

/** A page scan hung: recover now, ~10s in, so the next call works, rather than
 *  waiting out the 30s tool timeout and reusing the wedged session. Soft recovery
 *  keeps the view and its URL. */
export async function recoverFromWedge(action: string, sessionId: string): Promise<string> {
  const outcome = await resetWedgedBrowser(sessionId);
  log.warn(`action '${action}' wedged during page scan — wedge recovery: ${outcome}`);
  return wedgeRecoveryMessage(outcome);
}

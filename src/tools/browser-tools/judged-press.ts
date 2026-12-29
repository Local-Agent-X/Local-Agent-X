/**
 * After the gates let a call through: what they judged, and how they judge
 * another control, for the check right before the press (browser/single-press.ts
 * `checkTaken`). A control that came after the gates looked would otherwise be
 * pressed with nobody asked.
 */
import { approvedAsNamedOnly, judgedForPress } from "../../browser/single-press.js";
import { commitAsksFor } from "./agent-gates.js";
import { controlOfCall, type PressReads } from "./pressed-control.js";
import { pressTargetOf } from "./press-target.js";
import { orderAsksFor } from "./purchase-guard.js";
import type { PageLook } from "./unread-button.js";

export async function judgeWhatIsPressed(
  action: string, args: Record<string, unknown>, on: { url: string; sessionId: string }, look: PageLook, reads: PressReads,
): Promise<void> {
  const target = pressTargetOf(action, args);
  // After a yes the press is bound to the control it was given for.
  if (!target || target.by === "focus" || target.by === "script" || approvedAsNamedOnly()) return;
  const { page } = await look();
  const judged = (await controlOfCall(action, args, look, reads))?.name;
  judgedForPress(judged, (control) => orderAsksFor(action, args, control, page) || commitAsksFor(action, args, control, on.url, on.sessionId, page));
}

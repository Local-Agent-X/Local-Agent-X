/**
 * After the gates let a call through: what they judged, and how they judge
 * another control, for the check right before the press (browser/single-press.ts
 * `whatChanged`). A control that came after the gates looked would otherwise be
 * pressed with nobody asked: one that may pay puts up a card then, and any other
 * stops the call.
 */
import { approvedAsNamedOnly, judgedForPress } from "../../browser/single-press.js";
import { commitAsksFor, paysFor } from "./agent-gates.js";
import { controlOfCall, pressesByKey, type PressReads } from "./pressed-control.js";
import { pressTargetOf } from "./press-target.js";
import { orderAsksFor } from "./purchase-guard.js";
import type { PageLook } from "./unread-button.js";

export async function judgeWhatIsPressed(
  action: string, args: Record<string, unknown>, on: { url: string; sessionId: string }, look: PageLook, reads: PressReads,
): Promise<void> {
  const target = pressTargetOf(action, args);
  // After a yes the press is bound to the control it was given for; what comes in
  // the place of one that was not known then is judged like any other.
  const afterYes = approvedAsNamedOnly();
  const byKey = pressesByKey(action, args);
  if ((!target || target.by === "focus" || target.by === "script") && !byKey) return;
  const { page } = await look();
  const judged = afterYes ? null : await controlOfCall(action, args, look, reads);
  judgedForPress(judged,
    // Which control a key presses is first known at the press. For an order that is
    // time enough to ask; what an agent asks before by key is its gate's to say.
    (control) => (afterYes || !byKey) && commitAsksFor(action, args, control, on.url, on.sessionId, page),
    (control) => orderAsksFor(action, args, control, page, on.url) || (afterYes || !byKey) && paysFor(action, args, control, on.url, on.sessionId));
}

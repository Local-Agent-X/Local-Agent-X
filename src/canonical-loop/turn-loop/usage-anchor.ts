// Where a turn's real usage, as the provider counted it, sits on the view the
// next turn is sized by (compact-history.ts): what it already counted, and the
// rows since, which are estimated.

import type { CanonicalMessage } from "../contract-types.js";
import type { LastTurnUsage } from "../op-usage.js";
import type { TokenAnchor } from "../../context-manager/token-estimation.js";
import { pictureTokens } from "./row-pictures.js";
import { isSummaryRow } from "./summary-row.js";
import type { ScreenshotsLeftOut } from "./supersede-screenshots.js";

// Map a real-usage reading (from op_turns) onto the current message view: find
// the first row appended AFTER the anchoring response, so everything before it
// is covered by the provider's own token count and only the tail is estimated.
// Rows are ordered by (turnIdx, seqInTurn); within the anchor turn the response
// is the assistant row, so post-response rows are everything after it. A
// tool-only turn finalizes NO assistant row — there its tool_results (and
// anything appended after them, e.g. nudges) are the post-response tail.
// The view may open with the op's summary row: the anchoring response counted
// it, so it sits before the split like any earlier row (the caller checks the
// usage was measured on a view of this shape before asking).
// Honesty rule: if the view can't be mapped reliably — a row without turnIdx
// (synthetic/reshaped view), a summary row anywhere but first, or rows that
// don't cleanly split around the anchor turn — return null and let the caller
// use the pure estimate for the whole view. Never guess a slice point.
export function locateAnchor(
  messages: CanonicalMessage[],
  usage: LastTurnUsage,
): TokenAnchor | null {
  const from = messages.length > 0 && isSummaryRow(messages[0]) ? 1 : 0;
  for (let i = from; i < messages.length; i++) {
    if (typeof messages[i].turnIdx !== "number" || isSummaryRow(messages[i])) return null;
  }

  let lastAssistant = -1; // last assistant row of the anchor turn (the response)
  let firstToolResult = -1; // first tool_result of the anchor turn (tool-only turns)
  let firstLater = messages.length; // first row of any later turn
  for (let i = from; i < messages.length; i++) {
    const t = messages[i].turnIdx as number;
    if (t === usage.turnIdx) {
      if (messages[i].role === "assistant") lastAssistant = i;
      if (messages[i].role === "tool_result" && firstToolResult === -1) firstToolResult = i;
    } else if (t > usage.turnIdx && i < firstLater) {
      firstLater = i;
    }
  }

  let estimateFrom: number;
  if (lastAssistant >= 0) estimateFrom = lastAssistant + 1;
  else if (firstToolResult >= 0) estimateFrom = firstToolResult;
  else estimateFrom = firstLater;

  // The anchored/estimated split must be a clean suffix: no later-turn row
  // before it, no earlier-turn row after it. Anything else means the view was
  // reordered or collapsed across the boundary — not mappable.
  for (let i = from; i < messages.length; i++) {
    const t = messages[i].turnIdx as number;
    if (i < estimateFrom && t > usage.turnIdx) return null;
    if (i >= estimateFrom && t < usage.turnIdx) return null;
  }

  return { anchorTokens: usage.contextTokens, estimateFrom };
}

/**
 * The last turn's measured size, less the pictures it was sent and this view
 * leaves out: those its rows let go of after the response it measured.
 */
export function withoutPicturesGone(anchor: TokenAnchor | null, view: CanonicalMessage[], stored: CanonicalMessage[], leftOut: ScreenshotsLeftOut["leftOut"]): TokenAnchor | null {
  if (!anchor || anchor.estimateFrom >= view.length) return anchor;
  const next = view[anchor.estimateFrom].messageId;
  const from = stored.findIndex((m) => m.messageId === next);
  const gone = view.slice(0, anchor.estimateFrom).filter((m) => (leftOut.get(m.messageId) ?? -1) >= from);
  return { ...anchor, anchorTokens: Math.max(0, anchor.anchorTokens - pictureTokens(gone)) };
}

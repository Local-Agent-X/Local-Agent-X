/**
 * Which irreversible TOOLS the irreversible floor (approval-decision.ts) cards.
 *
 * What can be undone is each destructive tool's policy row (`undo`); an
 * irreversible tool asks before running unless its row says why not
 * (`uncarded`), so a tool added later is carded by default. Under Power (the
 * default profile) destructive means "allow", so until 2026-09-26 app_delete, a
 * confirmed memory_forget and marketplace_install ran with no card.
 */
import { policyRowOf } from "./tool-registry.js";

/** Why a non-shell tool call cannot be undone and needs its confirm, or null.
 *  A confirmed hard forget always asks, whatever the human's latest message
 *  (`_userText`) says: a word like "delete" in it may be about a temp file, so
 *  it is not the user asking for this delete (owner, 2026-12-26). */
export function irreversibleToolReason(
  toolName: string,
  args: Record<string, unknown>,
  _userText = "",
): string | null {
  const undo = policyRowOf(toolName)?.undo;
  if (!undo || !("irreversible" in undo) || undo.uncarded) return null;
  // A two-step forget: the first call previews, only `confirm: true` deletes.
  if (undo.previewsUntil && args[undo.previewsUntil] !== true) return null;
  return `irreversible tool (${toolName})`;
}

/** A turn takes its chat's slot (session/turn-lock.ts), or says why it may not. */
import type { AcquireDecision } from "../../../session/turn-lock.js";

/** Why a turn may not start, to the owner and to anyone else. */
export interface RefusedTurn { message: string; othersMessage: string }
export const toAnyone = (message: string): RefusedTurn => ({ message, othersMessage: message });
export const BUSY_CONVERSATION = "This conversation is busy with another turn.";

/** Take the session's turn slot for this turn, or say why it may not. A turn
 *  with the caller's own controller (RunChatTurnArgs.turnAbort) replaces
 *  none: stopped before it took the slot, it takes none, and a turn already
 *  there refuses it (with none there, tryAcquireOrReplace takes the slot
 *  before it awaits). Any other turn replaces one there that has not
 *  committed; a committing one refuses it. */
export async function takeTurnSlot(sessionId: string, turnAbort: AbortController, ownController: boolean, origin: string): Promise<AcquireDecision | RefusedTurn> {
  const { awaitFinishingTurn, hasActiveTurn, tryAcquireOrReplace } = await import("../../../session/turn-lock.js");
  // A turn that is only saving is no longer busy: wait out its save first.
  if (ownController) await awaitFinishingTurn(sessionId);
  if (ownController && turnAbort.signal.aborted) return toAnyone("This turn was stopped before it started.");
  if (ownController && hasActiveTurn(sessionId)) return toAnyone(BUSY_CONVERSATION);
  const decision = await tryAcquireOrReplace(sessionId, turnAbort, origin);
  if (decision.allowed) return decision;
  const prev = decision.previous!;
  const message = `Your previous request is still running (started ${Math.round(prev.elapsedMs / 1000)}s ago, ` +
    `iteration ${prev.iteration}, last action ${prev.lastToolName || "in progress"}). ` +
    `Cancel it first or wait for it to finish.`;
  return { message, othersMessage: BUSY_CONVERSATION };
}

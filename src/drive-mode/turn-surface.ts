/**
 * Which surface a chat's turn came from: Handler mode's orb, or Agent X's
 * own window.
 *
 * Handler mode continues the chat that is open (desktop/src/drive-orb.ts), so
 * the orb speaks in ordinary chats as well as in the `drive-…` ones it opens
 * when no chat is. What makes a drive turn is that the orb said it.
 *
 * A drive chat is listed with the others in Agent X's window, and the owner
 * goes on typing in it there once drive mode is over. A turn typed there is
 * an ordinary one, with the browser and every other tool: as a drive turn it
 * had `computer` alone, found the page open in Agent X's own browser, and
 * said it could not click it (live, 2026-12-18). So a drive chat's turn is a
 * drive turn only when the orb said it: the orb tags its messages with
 * DRIVE_ORB_SURFACE (public/js/drive-orb.js), the chat socket notes each
 * message's surface (chat-ws/message-router.ts), and a turn takes the
 * surface of the newest message when it starts (server/lifecycle.ts). A
 * message sent mid-turn does not change the turn it lands in.
 *
 * With no message noted (a test, a turn started some other way) a drive
 * chat's turn stays a drive turn, as before. An ordinary chat is the other way
 * round: only a turn the orb's own message started is a drive turn, and only
 * until that turn ends, so a turn the app starts there later (an agent's
 * result, a reply from the inbox) never inherits the orb's approvals.
 */
import { hasMessageWaiting } from "../agent-loop/inject-queue.js";
import { declareProcessLocalState } from "../session/process-local-state.js";

export const DRIVE_SESSION_PREFIX = "drive-";

/** Is this the chat drive mode's orb opened? Whether its current turn is a
 *  drive turn is isDriveTurn: typed in Agent X's window, it is an ordinary
 *  one. */
export function isDriveSession(sessionId: string | undefined): boolean {
  return !!sessionId && sessionId.startsWith(DRIVE_SESSION_PREFIX);
}

/** The `surface` the orb puts on every message it sends. */
export const DRIVE_ORB_SURFACE = "drive-orb";

/** Did the chat's newest message come from the orb? A drive chat keeps either
 *  answer; an ordinary chat is here only while the answer is yes. */
const newestFromOrb = new Map<string, boolean>();
/** Drive chats whose current turn Agent X's window started. */
const typedTurns = new Set<string>();
/** Ordinary chats whose current turn the orb started, with that turn's mark. */
const orbTurns = new Map<string, symbol>();
// A run placed in the worker process would read a typed turn as an orb one,
// and an ordinary chat's orb turn as a typed one.
declareProcessLocalState("drive turn typed in the window", (sessionId) => typedTurns.has(sessionId));
declareProcessLocalState("drive turn in an ordinary chat", (sessionId) => orbTurns.has(sessionId));

/** Note the surface of a message arriving for `sessionId`. */
export function noteMessageSurface(sessionId: string, surface: unknown): void {
  const fromOrb = surface === DRIVE_ORB_SURFACE;
  if (fromOrb || isDriveSession(sessionId)) newestFromOrb.set(sessionId, fromOrb);
  else newestFromOrb.delete(sessionId);
}

/** Did the orb send this chat's newest message? */
export function newestMessageFromOrb(sessionId: string): boolean {
  return newestFromOrb.get(sessionId) === true;
}

/** A turn starts in `sessionId`: it takes the newest message's surface. Call
 *  what it returns when the turn ends. */
export function startTurnSurface(sessionId: string): () => void {
  if (isDriveSession(sessionId)) {
    if (newestFromOrb.get(sessionId) === false) typedTurns.add(sessionId);
    else typedTurns.delete(sessionId);
    return () => {};
  }
  if (!newestFromOrb.delete(sessionId)) {
    orbTurns.delete(sessionId);
    return () => {};
  }
  const turn = Symbol(sessionId);
  orbTurns.set(sessionId, turn);
  return () => {
    // A turn that replaced this one has its own surface.
    if (orbTurns.get(sessionId) !== turn) return;
    orbTurns.delete(sessionId);
    // Words the orb sent mid-turn were read by it, unless they are still
    // queued: those become a turn of their own, the orb's (inject-router.ts).
    if (!hasMessageWaiting(sessionId)) newestFromOrb.delete(sessionId);
  };
}

/** Is the current turn in this chat a drive turn: one the orb's words started? */
export function isDriveTurn(sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  return isDriveSession(sessionId) ? !typedTurns.has(sessionId) : orbTurns.has(sessionId);
}

/** Forget every noted surface. For tests. */
export function resetTurnSurfaces(): void {
  newestFromOrb.clear();
  typedTurns.clear();
  orbTurns.clear();
}

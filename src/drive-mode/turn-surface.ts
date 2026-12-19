/**
 * Which surface a drive chat's turn came from: the orb, or Agent X's own
 * window.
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
 * chat's turn stays a drive turn, as before.
 */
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

/** Per drive chat: did its newest message come from the orb? */
const newestFromOrb = new Map<string, boolean>();
/** Drive chats whose current turn Agent X's window started. */
const typedTurns = new Set<string>();
// A run placed in the worker process would read a typed turn as an orb one.
declareProcessLocalState("drive turn typed in the window", (sessionId) => typedTurns.has(sessionId));

/** Note the surface of a message arriving for `sessionId`. */
export function noteMessageSurface(sessionId: string, surface: unknown): void {
  if (!isDriveSession(sessionId)) return;
  newestFromOrb.set(sessionId, surface === DRIVE_ORB_SURFACE);
}

/** A turn starts in `sessionId`: it takes the newest message's surface. */
export function startTurnSurface(sessionId: string): void {
  if (!isDriveSession(sessionId)) return;
  if (newestFromOrb.get(sessionId) === false) typedTurns.add(sessionId);
  else typedTurns.delete(sessionId);
}

/** Is the current turn in this chat a drive turn: a drive chat, spoken to
 *  from the orb? */
export function isDriveTurn(sessionId: string | undefined): boolean {
  return isDriveSession(sessionId) && !typedTurns.has(sessionId as string);
}

/** Forget every noted surface. For tests. */
export function resetTurnSurfaces(): void {
  newestFromOrb.clear();
  typedTurns.clear();
}

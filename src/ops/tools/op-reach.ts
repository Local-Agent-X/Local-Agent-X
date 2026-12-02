// Which ops a call may inspect, wait on, stop or redirect by id (op_status,
// op_wait, op_kill, op_redirect).
//
// The owner's work reaches every op on this machine, as before. Work someone
// other than the owner started (a turn another Agent X, an app on this
// computer or a non-owner's bridge message started, and everything it handed
// work to: ops/delegation.ts delegatingStarter), or work whose lineage could
// not be read, reaches only what it started itself (opInCallersWork). Without
// that, such a turn could list the owner's running chat turn, read its task,
// stop it, or put words into it, and the owner's turn would then act on them
// as the owner's own (another Agent X asked, the app changed).
import { delegatingStarter, opInCallersWork } from "../delegation.js";

/** Whether a call from `sessionId` (op `callerOpId`) is in work the owner
 *  did not start, or whose starter could not be read. */
export function inSomeoneElsesWork(sessionId: string, callerOpId?: string): boolean {
  return delegatingStarter(sessionId, callerOpId) !== null;
}

/** Null when a call from `sessionId` (op `callerOpId`) may act on op
 *  `opId`; else why not. Says nothing of whether the op exists. */
export function opOutOfReach(opId: string, sessionId: string, callerOpId?: string): string | null {
  if (!inSomeoneElsesWork(sessionId, callerOpId) || opInCallersWork(opId, sessionId, callerOpId)) return null;
  return `op ${opId} is not a task this conversation started. This conversation was not started by this machine's owner, so it reaches only the background tasks it started itself.`;
}

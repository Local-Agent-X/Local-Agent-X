/**
 * An op that was written and never submitted ends here: as failed, once.
 *
 * Left as it was, it read as work still to do, on every restart, though no part
 * of the loop would ever take it up (recoverable.ts).
 */
import { readOp, withOpLock, writeOp } from "../ops/op-store.js";
import { noteTurnSaved } from "../ops/unsaved-turns.js";
import { releaseOpFromSession } from "../ops/session-bridge.js";
import { emit } from "./event-emitter.js";
import { neverSubmitted } from "./recoverable.js";

/** False for an op that was submitted after all, or has ended. */
export function failUnsubmittedOp(opId: string): boolean {
  const failed = withOpLock(opId, () => {
    const op = readOp(opId);
    if (!op || !neverSubmitted(op)) return false;
    writeOp({
      ...op, status: "failed", completedAt: new Date().toISOString(),
      canonical: { ...op.canonical, flagValue: true, state: "failed", ...(op.sessionId ? { sessionId: op.sessionId } : {}) },
    });
    return true;
  });
  if (!failed) return false;
  noteTurnSaved(opId); // whoever ends it here says it in the chat itself
  emit(opId, "state_changed", { from: null, to: "failed", reason: "never_submitted" });
  releaseOpFromSession(opId);
  return true;
}

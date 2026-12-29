/**
 * An op whose launch was refused because an earlier worker still holds its
 * claim (process-execution-claim.ts). It is parked on the scheduler's own retry
 * timer and asks again, spending no launch attempt. The wait ends when that
 * worker exits, when its silence reaches the claim's ceiling (counted from its
 * last heartbeat, not from now), or when the user stops the op, which wakes it.
 */
import type { Op } from "../ops/types.js";
import { createLogger } from "../logger.js";
import { earlierWorkerFor } from "./agent-runner/queued-beat.js";
import { emit } from "./event-emitter.js";
import { persistOpKeepingSignals } from "./op-persist.js";
import type { LiveExecutionOwnerError } from "./process-execution-claim.js";
import { TROUBLE_TO_OTHERS } from "./public/others-words.js";

const logger = createLogger("canonical-loop.execution-owner-wait");

/** The error-event code the wait is announced under; not a failure of the run. */
export const EXECUTION_OWNER_WAIT_CODE = "execution_owner_wait";

/** Asking again slows as the wait grows: half the time waited so far, within
 *  these bounds. */
const RECHECK_MIN_MS = 5_000;
const RECHECK_MAX_MS = 30_000;

/** Record and announce the wait; answers how long until the launch is tried again. */
export function waitForLiveOwner(op: Op, owner: LiveExecutionOwnerError): number {
  const now = Date.now();
  if (!op.canonical) op.canonical = {};
  const earlier = op.canonical.ownerWait;
  const since = earlier?.since ?? new Date(now).toISOString();
  const until = owner.silentUntil === null ? null : new Date(owner.silentUntil).toISOString();

  let delayMs = Math.min(RECHECK_MAX_MS, Math.max(RECHECK_MIN_MS, (now - Date.parse(since)) / 2));
  // One past the ceiling: the claim is dead only once its silence exceeds it.
  if (owner.silentUntil !== null) delayMs = Math.min(delayMs, Math.max(0, owner.silentUntil - now) + 1);
  if (op.canonical.cancelRequestedAt) delayMs = 0;

  op.canonical.ownerWait = { since, until };
  op.canonical.retryNotBefore = new Date(now + delayMs).toISOString();
  persistOpKeepingSignals(op);
  // Said once, and again only when what it says changes.
  if (!earlier || earlier.until !== until) {
    const message = `Waiting for ${earlierWorkerFor(op)}`;
    logger.info(`[${op.id}] ${message}`);
    emit(op.id, "error", { code: EXECUTION_OWNER_WAIT_CODE, message, retryable: true, othersMessage: TROUBLE_TO_OTHERS });
  }
  return delayMs;
}

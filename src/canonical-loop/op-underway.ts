/**
 * Whether an open op (active-ops.ts) is under way now: a worker drives it, or
 * this process is about to go on with it. An open op is only one that has not
 * ended: it can be paused for weeks, or left on disk by a process that died.
 *
 *   - paused: no worker, and nothing goes on until someone resumes it. Never.
 *   - queued: no worker. Under way while this process's scheduler holds it (a
 *     lane slot, or a wait it wakes from itself, such as a provider outage's);
 *     otherwise it waits on something else, or nothing knows of it.
 *   - running, cancelling: a worker drives it (one waiting on an approval
 *     included), unless its process died and nothing has recovered it yet.
 *
 * The proof is the scheduler's own record, which starts empty with the
 * process. An op a worker process submits is in that process's scheduler, not
 * this one, so a live lease renewed since this process started counts too: no
 * earlier process can have written it. What neither shows is not under way.
 */
import type { ActiveCanonicalOp } from "./active-ops.js";
import { leaseRenewedSince } from "./lease.js";
import { isHeldByScheduler } from "./scheduler.js";

const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;

export function isOpUnderway(op: Pick<ActiveCanonicalOp, "opId" | "state" | "leaseExpiresAt">): boolean {
  if (op.state === "paused") return false;
  if (isHeldByScheduler(op.opId)) return true;
  return op.state !== "queued" && leaseRenewedSince(op.leaseExpiresAt, PROCESS_STARTED_AT);
}

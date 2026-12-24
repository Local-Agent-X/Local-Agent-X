// An op on disk as the loop writes one, and its events through the loop's own
// seam, for the watch feed's tests.
import { emitCanonicalEvent, getLeaseConfig } from "../canonical-loop/index.js";
import type { CanonicalOpFields } from "../canonical-loop/public/op-facts.js";
import { newOpId, writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";

/** The lease columns as the loop leaves them: a worker holds a running or cancelling op, and no other. */
const leaseFor = (state: CanonicalOpFields["state"]): CanonicalOpFields =>
  state === "running" || state === "cancelling"
    ? { leaseOwner: "w-test", leaseGeneration: 1, leaseExpiresAt: new Date(Date.now() + getLeaseConfig().leaseDurationMs).toISOString() }
    : { leaseOwner: null, leaseExpiresAt: null };

export function putOp(type: string, over: Partial<Op> = {}, state: CanonicalOpFields["state"] = "running", sessionId?: string): Op {
  const op = {
    id: newOpId("watch"), type, task: "RAW TASK TEXT", contextPack: {}, lane: "interactive",
    retryPolicy: { maxRecoveryAttempts: 0, backoffMs: [] }, ownerId: "u", visibility: "private",
    status: "running", createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), attemptCount: 1,
    canonical: { state, flagValue: true, ...leaseFor(state), ...(sessionId ? { sessionId } : {}) }, ...over,
  } as unknown as Op;
  writeOp(op);
  return op;
}

/** The op moves to `to`, on disk and then as its event, as the state machine does it. */
export function moveOp(op: Op, to: NonNullable<CanonicalOpFields["state"]>): void {
  const from = op.canonical?.state;
  op.canonical = { ...op.canonical, ...leaseFor(to), state: to } as Op["canonical"];
  op.status = ({ succeeded: "completed", failed: "failed", cancelled: "cancelled", paused: "paused", queued: "pending" } as Record<string, Op["status"]>)[to] ?? "running";
  writeOp(op);
  emitCanonicalEvent(op.id, "state_changed", { from, to, reason: "test" });
}

/** An agent's run, by the id the Handler gave the agent. */
export const agentRuntime = (agentId: string) => ({ runtimeDescriptor: { kind: "delegated-op", adapter: "provider-exact", surface: { runId: agentId } } }) as unknown as Partial<Op>;

export { emitCanonicalEvent as emitOpEvent };

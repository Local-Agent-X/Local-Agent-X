// Which open ops are being worked: by this process's scheduler, or by a lease
// renewed since this process started, and by nothing else.
import { afterEach, describe, expect, it } from "vitest";
import { enqueueOp, getLeaseConfig, resetLeaseConfig, resetScheduler, setLeaseClock } from "./index.js";
import type { ActiveCanonicalOp } from "./active-ops.js";
import { isOpUnderway } from "./op-underway.js";
import { _setExecutionBackendResolverForTest, evictWorker, pumpScheduler } from "./scheduler.js";
import type { ExecutionBackend } from "./execution-backend.js";
import type { CanonicalOpFields } from "./types.js";
import { newOpId, writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";

const PROCESS_START = Date.now() - process.uptime() * 1000;
const lease = (renewedAt: number): string => new Date(renewedAt + getLeaseConfig().leaseDurationMs).toISOString();
const open = (state: string, leaseExpiresAt: string | null = null, opId = "op_unknown_here"): Pick<ActiveCanonicalOp, "opId" | "state" | "leaseExpiresAt"> => ({ opId, state, leaseExpiresAt });

function queuedOp(canonical: CanonicalOpFields = {}): string {
  const id = newOpId("underway");
  writeOp({
    id, type: "freeform", task: "t", contextPack: {}, lane: "interactive", retryPolicy: { maxRecoveryAttempts: 0, backoffMs: [] },
    ownerId: "u", visibility: "private", status: "pending", createdAt: new Date().toISOString(), attemptCount: 0,
    canonical: { state: "queued", flagValue: true, ...canonical },
  } as unknown as Op);
  return id;
}

afterEach(() => { resetScheduler(); resetLeaseConfig(); });

describe("isOpUnderway", () => {
  it("a paused op never is, whatever lease it carries", () => {
    expect(isOpUnderway(open("paused"))).toBe(false);
    expect(isOpUnderway(open("paused", lease(Date.now())))).toBe(false);
  });

  it("a running or cancelling op is while a worker renews its lease, and not once it lapses", () => {
    for (const state of ["running", "cancelling"]) {
      const expiresAt = lease(Date.now());
      expect(isOpUnderway(open(state, expiresAt))).toBe(true);
      expect(isOpUnderway(open(state))).toBe(false);
      setLeaseClock(() => Date.parse(expiresAt));
      expect(isOpUnderway(open(state, expiresAt))).toBe(false);
      resetLeaseConfig();
    }
  });

  it("one an earlier process left running is not, though its lease has not lapsed yet", () => {
    setLeaseClock(() => PROCESS_START);
    expect(isOpUnderway(open("running", lease(PROCESS_START - 1_000)))).toBe(false);
    expect(isOpUnderway(open("running", lease(PROCESS_START + 1_000)))).toBe(true);
  });

  it("a queued op is only while this process's scheduler holds it, waiting out a retry included", () => {
    const parked = queuedOp();
    expect(isOpUnderway(open("queued", null, parked))).toBe(false);
    enqueueOp(parked, "interactive");
    expect(isOpUnderway(open("queued", null, parked))).toBe(true);
    const retrying = queuedOp({ retryNotBefore: new Date(Date.now() + 60_000).toISOString() });
    enqueueOp(retrying, "interactive");
    expect(isOpUnderway(open("queued", null, retrying))).toBe(true);
  });

  it("an op this process drives is, even when a stalled thread let its lease lapse, until it is evicted", () => {
    const backend = {
      id: "underway-test", adapterProvisioning: "backend",
      place: () => ({ targetId: "t", disposition: "ready" }), acceptsPlacement: () => true,
      startWithoutAdapter: () => ({ done: new Promise<void>(() => {}) }),
    } as unknown as ExecutionBackend;
    _setExecutionBackendResolverForTest(() => backend);
    const id = queuedOp();
    enqueueOp(id, "interactive");
    pumpScheduler();
    const lapsed = open("running", new Date(0).toISOString(), id);
    expect(isOpUnderway(lapsed)).toBe(true);
    evictWorker(id);
    expect(isOpUnderway(lapsed)).toBe(false);
  });
});

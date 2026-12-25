// An op whose claim an earlier worker still holds: who counts as that worker,
// and what a launch it refuses does. Calling a live worker dead lets two
// processes drive one op; failing the op because one is alive loses the run.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Op } from "../ops/types.js";
import type { ProcessExecutionClaim } from "./process-execution-claim.js";

const priorDataDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "lax-owner-wait-"));
process.env.LAX_DATA_DIR = dataDir;

const {
  checkProcessExecutionRecoveryOwnership,
  claimProcessExecution,
  heartbeatProcessExecutionClaim,
  ownerEvidence,
  parseProcessExecutionClaim,
  readProcessExecutionClaim,
  removeProcessExecutionClaim,
  STALE_OWNER_DEAD_CEILING_MS,
} = await import("./process-execution-claim.js");
const { ProcessExecutionBackend, PROCESS_EXECUTION_BACKEND_ID, PROCESS_EXECUTION_TARGET_ID } =
  await import("./process-execution-backend.js");
const { _setExecutionBackendResolverForTest, enqueueOp, pumpScheduler, resetScheduler } = await import("./scheduler.js");
const { opCancel, opResume } = await import("./control-api.js");
const { acquireLease, releaseLease } = await import("./lease.js");
const { transitionOp } = await import("./state-machine.js");
const { readCanonicalEvents } = await import("./store.js");
const { earlierWorkerFor } = await import("./agent-runner/queued-beat.js");
const { readOp, writeOp } = await import("../ops/op-store.js");
const { currentProcessIncarnation } = await import("../persistence/process-incarnation.js");

const DENIED_PID = 424_242;
const FRESH = 0;
const STALE = 60_000;
const PAST_CEILING = STALE_OWNER_DEAD_CEILING_MS + 60_000;

let seq = 0;
const newOpId = (): string => `op-owner-wait-${++seq}`;

function claimBy(pid: number, heartbeatAgeMs: number, incarnation?: string, opId = newOpId()): ProcessExecutionClaim {
  const at = new Date(Date.now() - heartbeatAgeMs).toISOString();
  return {
    schemaVersion: 1, opId, backendId: PROCESS_EXECUTION_BACKEND_ID, targetId: PROCESS_EXECUTION_TARGET_ID,
    placementRevision: 1, token: "owner", pid, processStartedAt: at, heartbeatAt: at,
    ...(incarnation ? { incarnation } : {}),
  };
}

/** DENIED_PID exists but may not be signalled; every other pid answers for real. */
function denySignals(): void {
  const realKill = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === DENIED_PID) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return realKill(pid, signal);
  });
}

afterEach(() => {
  resetScheduler();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => {
  if (priorDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = priorDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("whether a claim's owner still runs", () => {
  it("the process the claim names: alive, and unknown once it stops reporting", () => {
    const self = currentProcessIncarnation();
    expect(ownerEvidence(claimBy(process.pid, FRESH, self))).toBe("alive");
    expect(ownerEvidence(claimBy(process.pid, STALE, self))).toBe("unknown");
  });

  it("a later process with the same pid: dead at once, however fresh the heartbeat", () => {
    const claim = claimBy(process.pid, FRESH, `${process.pid}:an-earlier-start`);
    expect(ownerEvidence(claim)).toBe("dead");
    expect(claimProcessExecution(claim)).toBe(true);
    expect(checkProcessExecutionRecoveryOwnership(claim.opId, true)).toBe("clear");
    expect(readProcessExecutionClaim(claim.opId)).toBeNull();
  });

  it.each([undefined, `${DENIED_PID}:start`])("one it may not signal (incarnation %s): exists, up to the ceiling", incarnation => {
    denySignals();
    expect(ownerEvidence(claimBy(DENIED_PID, FRESH, incarnation))).toBe("alive");
    expect(ownerEvidence(claimBy(DENIED_PID, STALE, incarnation))).toBe("unknown");
    expect(ownerEvidence(claimBy(DENIED_PID, PAST_CEILING, incarnation))).toBe("dead");
  });

  it("a claim written before incarnations were kept reads, and is judged by its pid", () => {
    const claim = claimBy(process.pid, FRESH);
    expect(parseProcessExecutionClaim(JSON.parse(JSON.stringify(claim)))).toEqual(claim);
    expect(ownerEvidence(claim)).toBe("alive");
    expect(ownerEvidence(claimBy(999_999_999, FRESH))).toBe("dead");
  });

  it("refuses a claim whose incarnation names another pid", () => {
    expect(() => parseProcessExecutionClaim(claimBy(17, FRESH, "18:start"))).toThrow("claim incarnation");
  });
});

describe("a launch an earlier worker refuses", () => {
  let ownerRuns = true;
  const spawn = vi.fn(() => Object.assign(new EventEmitter(), { pid: 54_321, kill: () => true, send: () => true }));

  beforeEach(() => {
    vi.useFakeTimers();
    ownerRuns = true;
    spawn.mockClear();
    vi.spyOn(ProcessExecutionBackend, "isEligible").mockReturnValue(true);
    const backend = new ProcessExecutionBackend({ spawn: spawn as never, isPidAlive: () => ownerRuns });
    _setExecutionBackendResolverForTest(() => backend);
  });

  /** A queued op with one launch retry to its name, whose claim is `ageMs` old. */
  async function launchOver(heartbeatAgeMs: number): Promise<ProcessExecutionClaim> {
    const claim = claimBy(17, heartbeatAgeMs);
    writeOp({
      id: claim.opId, type: "freeform", task: "resumed", model: "test-model", contextPack: {} as Op["contextPack"],
      lane: "background", retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] }, ownerId: "test", visibility: "private",
      status: "pending", createdAt: new Date().toISOString(), attemptCount: 0, canonical: { flagValue: true, state: "queued" },
    });
    expect(claimProcessExecution(claim)).toBe(true);
    enqueueOp(claim.opId, "background");
    pumpScheduler();
    await vi.advanceTimersByTimeAsync(0);
    return claim;
  }
  const waitNotices = (opId: string): string[] => readCanonicalEvents(opId)
    .filter(event => event.type === "error").map(event => (event.body as { message: string }).message);

  it("spends no attempt while the owner runs, says so once, and launches once it is gone", async () => {
    const claim = await launchOver(FRESH);
    // Reporting owner: refresh its heartbeat well past the op's whole retry budget.
    for (let i = 0; i < 40; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(heartbeatProcessExecutionClaim(claim, new Date().toISOString())).toBe(true);
    }
    expect(readOp(claim.opId)).toMatchObject({ attemptCount: 0, canonical: { state: "queued", ownerWait: { until: null } } });
    expect(waitNotices(claim.opId)).toEqual(["Waiting for an earlier worker of this run to finish"]);
    expect(spawn).not.toHaveBeenCalled();

    ownerRuns = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spawn).toHaveBeenCalledOnce();
    expect(readOp(claim.opId)?.attemptCount).toBe(0);
  });

  it("launches when the owner takes its own claim away", async () => {
    const claim = await launchOver(FRESH);
    expect(removeProcessExecutionClaim(claim)).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("a silent owner holds it only until its last heartbeat is as old as the ceiling, and it names that time", async () => {
    const silentFor = STALE_OWNER_DEAD_CEILING_MS - 90_000;
    const claim = await launchOver(silentFor);
    const until = Date.parse(claim.heartbeatAt) + STALE_OWNER_DEAD_CEILING_MS;
    const op = readOp(claim.opId)!;
    expect(op.canonical?.ownerWait?.until).toBe(new Date(until).toISOString());
    const named = new Date(Math.ceil(until / 60_000) * 60_000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    expect(earlierWorkerFor(op)).toBe(`an earlier worker of this run that stopped responding, until ${named} at the latest`);
    expect(waitNotices(claim.opId)).toEqual([`Waiting for ${earlierWorkerFor(op)}`]);

    await vi.advanceTimersByTimeAsync(89_000);
    expect(spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(spawn).toHaveBeenCalledOnce();
    expect(readOp(claim.opId)?.attemptCount).toBe(0);
    expect(waitNotices(claim.opId)).toHaveLength(1);
  });

  it("counts a heartbeat from the future as now, so the wait is one ceiling long", async () => {
    const claim = await launchOver(-6 * 60 * 60_000);
    const started = Date.now();
    await vi.advanceTimersByTimeAsync(STALE);
    const until = Date.parse(readOp(claim.opId)!.canonical!.ownerWait!.until!);
    expect(until - started).toBeLessThanOrEqual(STALE_OWNER_DEAD_CEILING_MS);
    await vi.advanceTimersByTimeAsync(STALE_OWNER_DEAD_CEILING_MS - STALE - 1_000);
    expect(spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("does not spin: a long wait asks about twice a minute", async () => {
    const claim = await launchOver(STALE);
    await vi.advanceTimersByTimeAsync(120_000);
    const evidence = vi.fn(() => true);
    _setExecutionBackendResolverForTest(() => new ProcessExecutionBackend({ spawn: spawn as never, isPidAlive: evidence }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(evidence.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(evidence.mock.calls.length).toBeLessThanOrEqual(5);
    expect(readOp(claim.opId)?.canonical?.state).toBe("queued");
  });

  it("ends at once when the user stops the op", async () => {
    const claim = await launchOver(STALE);
    expect(opCancel(claim.opId, "user")).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(readOp(claim.opId)?.canonical?.state).toBe("cancelled");
    await vi.advanceTimersByTimeAsync(STALE_OWNER_DEAD_CEILING_MS);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("an op resumed while its worker is still exiting launches again without spending an attempt", async () => {
    const opId = newOpId();
    writeOp({
      id: opId, type: "freeform", task: "paused", model: "test-model", contextPack: {} as Op["contextPack"],
      lane: "background", retryPolicy: { maxRecoveryAttempts: 0, backoffMs: [] }, ownerId: "test", visibility: "private",
      status: "pending", createdAt: new Date().toISOString(), attemptCount: 0, canonical: { flagValue: true, state: "queued" },
    });
    enqueueOp(opId, "background");
    pumpScheduler();
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledOnce();
    const worker = spawn.mock.results[0].value as EventEmitter;

    // The worker runs the op, pauses it and lets its lease go; the user resumes it before the process is gone.
    const lease = acquireLease(opId, "worker-1");
    if (!lease.ok) throw new Error(lease.reason);
    transitionOp(readOp(opId)!, "running", "leased");
    transitionOp(readOp(opId)!, "paused", "pause_at_turn_boundary");
    expect(releaseLease(opId, lease.claim).ok).toBe(true);
    expect(opResume(opId, "user")).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledOnce();

    worker.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(readOp(opId)).toMatchObject({ attemptCount: 0, canonical: { state: "queued" } });
  });

  it("still counts a launch that failed for another reason", async () => {
    spawn.mockImplementationOnce(() => { throw new Error("spawn failed"); });
    ownerRuns = false;
    const claim = await launchOver(FRESH);
    await vi.advanceTimersByTimeAsync(10);
    expect(readOp(claim.opId)?.attemptCount).toBe(1);
  });
});

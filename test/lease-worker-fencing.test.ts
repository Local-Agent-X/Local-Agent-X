import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  awaitIdle,
  canonicalLoopEntry,
  readCanonicalEvents,
  registerAdapterForOp,
  resetBus,
  resetCanonicalRuntime,
  setLeaseConfig,
  resetLeaseConfig,
  resetScheduler,
} from "../src/canonical-loop/index.js";
import { _setStrictOpWriteFailureForTest, newOpId, readOp } from "../src/ops/op-store.js";
import type { Adapter, TurnResult } from "../src/canonical-loop/adapter-contract.js";
import type { Op } from "../src/ops/types.js";
import { awaitOpState } from "./canonical-loop/harness.js";

const opsBase = join(homedir(), ".lax", "operations");
let opId = "";

class AbortCompletesAdapter implements Adapter {
  readonly name = "abort-completes";
  readonly version = "0.0.1";
  abortCalls = 0;
  /** Runs as the worker gives up its turn, before anything the worker does next. */
  onAbort: (() => void) | null = null;
  get turnRunning(): boolean { return this.finish !== null; }
  private finish: ((result: TurnResult) => void) | null = null;

  runTurn(): Promise<TurnResult> {
    return new Promise(resolve => { this.finish = resolve; });
  }

  async abort(): Promise<void> {
    this.abortCalls++;
    this.onAbort?.();
    this.finish?.({
      providerState: { adapterName: this.name, adapterVersion: this.version, providerPayload: {} },
      terminalReason: undefined,
    });
  }
}

beforeEach(() => {
  process.env.LAX_CANONICAL_LOOP_INTERACTIVE = "1";
  // The fencing proof is the heartbeat noticing its claim is contended, so
  // only the tick is fast; the lease keeps its default length.
  setLeaseConfig({ heartbeatIntervalMs: 25 });
  opId = newOpId("worker-fencing");
});

afterEach(async () => {
  await awaitIdle(3_000).catch(() => undefined);
  resetScheduler();
  resetCanonicalRuntime();
  resetBus();
  resetLeaseConfig();
  _setStrictOpWriteFailureForTest(null);
  rmSync(join(opsBase, opId), { recursive: true, force: true });
  delete process.env.LAX_CANONICAL_LOOP_INTERACTIVE;
});

describe("worker lease fencing", () => {
  it("retries a queued op after an acquire persistence failure", async () => {
    const injected = Object.assign(new Error("injected acquire failure"), { code: "EIO" });
    _setStrictOpWriteFailureForTest(injected, "before_rename");
    registerAdapterForOp(opId, () => ({
      name: "completes",
      version: "0.0.1",
      async runTurn() {
        return {
          providerState: { adapterName: "completes", adapterVersion: "0.0.1", providerPayload: {} },
          terminalReason: "done" as const,
        };
      },
      async abort() {},
    }));

    canonicalLoopEntry(makeOp(opId));
    await awaitOpState(opId, "succeeded");
    expect(readCanonicalEvents(opId).filter(event => event.type === "lease_acquired")).toHaveLength(1);
  });

  it("aborts before an expired contended claim can be taken by another process", async () => {
    const adapter = new AbortCompletesAdapter();
    registerAdapterForOp(opId, () => adapter);
    canonicalLoopEntry(makeOp(opId));
    await awaitOpState(opId, "running");
    // Mid-turn, or the round's own writes spend the lock's 2 s before it counts
    // as abandoned, and the third heartbeat reclaims it instead of giving up.
    await waitFor(() => adapter.turnRunning);

    // The foreign holder leaves as the worker gives up. Left in place it blocks
    // the worker's release of its claim, which then got through only when its
    // wait happened to outlast the 2 s after which the lock counts as abandoned:
    // four 500 ms waits against a 2 s line, held on some runs and not on others.
    const lock = join(opsBase, opId, "operation.lock");
    adapter.onAbort = () => rmSync(lock, { force: true });
    writeFileSync(lock, "foreign-live-holder", { flag: "wx" });
    await waitFor(() => adapter.abortCalls > 0);
    // spawnSync stops this process, so the claim has to be given up before it.
    await waitFor(() => !readOp(opId)?.canonical?.leaseOwner);

    const gate = join(opsBase, opId, "lease-child-gate");
    mkdirSync(gate);
    writeFileSync(join(gate, "go"), "go");
    const child = spawnSync(process.execPath, [
      "--import=tsx",
      join(process.cwd(), "test", "fixtures", "lease-process-worker.ts"),
      "acquire", opId, "replacement-process", "0", gate,
    ], { cwd: process.cwd(), encoding: "utf8", timeout: 10_000, windowsHide: true });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain('"ok":true');
    expect(readOp(opId)?.canonical?.leaseOwner).toBe("replacement-process");
    expect(readCanonicalEvents(opId).filter(event => event.type === "turn_committed")).toHaveLength(0);
  }, 15_000);
});

function makeOp(id: string): Op {
  return {
    id,
    type: "freeform",
    task: "prove heartbeat fencing",
    contextPack: {},
    lane: "interactive",
    retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [] },
    ownerId: "test",
    visibility: "private",
    status: "pending",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
  };
}

/** Polls until `predicate` holds. No budget of its own: one shorter than a slow
 *  runner's stall fails a healthy run, and the test's timeout bounds a regression. */
async function waitFor(predicate: () => boolean): Promise<void> {
  while (!predicate()) await new Promise(resolve => setTimeout(resolve, 10));
}

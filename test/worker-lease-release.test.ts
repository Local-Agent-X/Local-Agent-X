/**
 * The lease a worker holds is released in the same synchronous run as the
 * transition that ended the run. A subscriber that reacts to that transition a
 * microtask later (an opResume on `paused`) must find the lease free; an await
 * added between the two would leave its op queued behind a finished worker.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  awaitIdle,
  canonicalLoopEntry,
  opPause,
  readCanonicalEvents,
  registerAdapterForOp,
  resetBus,
  resetCanonicalRuntime,
  resetLeaseConfig,
  resetScheduler,
  setToolDispatcher,
  subscribeOpEvents,
} from "../src/canonical-loop/index.js";
import { newOpId, readOp } from "../src/ops/op-store.js";
import type { Op } from "../src/ops/types.js";
import { FakeAdapter, scriptMultiTurn } from "./canonical-loop/fake-adapter.js";

const tracked: string[] = [];

beforeEach(() => {
  process.env.LAX_CANONICAL_LOOP_INTERACTIVE = "1";
});

afterEach(async () => {
  await awaitIdle(3_000).catch(() => undefined);
  resetScheduler();
  resetCanonicalRuntime();
  resetBus();
  resetLeaseConfig();
  for (const id of tracked.splice(0)) {
    rmSync(join(homedir(), ".lax", "operations", id), { recursive: true, force: true });
  }
  delete process.env.LAX_CANONICAL_LOOP_INTERACTIVE;
});

function mkOp(label: string, budget: Record<string, number> = {}): Op {
  const id = newOpId(`leaserel_${label}`);
  tracked.push(id);
  return {
    id,
    type: "freeform",
    task: `lease release ${label}`,
    contextPack: { budget } as unknown as Op["contextPack"],
    lane: "interactive",
    retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [5_000] },
    ownerId: "test-lease-release",
    visibility: "private",
    status: "pending",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
  };
}

/** Run the op and read its lease one microtask after it reaches `target`. */
async function leaseOwnerAfter(op: Op, target: string): Promise<string | null | undefined> {
  const seen = new Promise<string | null | undefined>((resolve) => {
    subscribeOpEvents(op.id, (event) => {
      if (event.type !== "state_changed" || (event.body as { to?: string }).to !== target) return;
      queueMicrotask(() => resolve(readOp(op.id)?.canonical?.leaseOwner));
    });
  });
  registerAdapterForOp(op.id, () => new FakeAdapter({
    script: scriptMultiTurn([
      {
        toolCalls: [{ toolCallId: "lr-0", tool: "search", args: {} }],
        providerStatePayload: { usageInputTokens: 400, usageOutputTokens: 200 },
      },
      { text: "never reached", terminal: "done" },
    ]),
  }));
  canonicalLoopEntry(op);
  const owner = await seen;
  await awaitIdle(3_000);
  return owner;
}

function closingReason(opId: string): unknown {
  return (readCanonicalEvents(opId).filter((e) => e.type === "lease_lost").at(-1)?.body as { reason?: unknown }).reason;
}

function dispatchWith(onDispatch: () => void): void {
  setToolDispatcher({
    async dispatch(call) {
      onDispatch();
      return { toolCallId: call.toolCallId, status: "ok", result: { ok: true }, durationMs: 1 };
    },
  });
}

describe("the lease is released with the transition that ends the run", () => {
  it("pause at a turn boundary", async () => {
    const op = mkOp("pause");
    dispatchWith(() => { opPause(op.id, "tester"); });
    expect(await leaseOwnerAfter(op, "paused")).toBeNull();
    expect(closingReason(op.id)).toBe("paused");
  });

  it("wall clock spent, read at the turn boundary", async () => {
    const op = mkOp("clock", { maxWallTimeMs: 40 });
    // Holds the thread, so the armed timer cannot be what ends the op mid-turn.
    dispatchWith(() => { const until = Date.now() + 60; while (Date.now() < until) { /* spin */ } });
    expect(await leaseOwnerAfter(op, "failed")).toBeNull();
    expect(closingReason(op.id)).toBe("deadline_exceeded");
  });

  it("a per-turn stop", async () => {
    const op = mkOp("tokens", { maxTokens: 500 });
    dispatchWith(() => undefined);
    expect(await leaseOwnerAfter(op, "succeeded")).toBeNull();
    expect(closingReason(op.id)).toBe("iteration_checkpoint");
  });

  it("a turn that throws", async () => {
    const op = mkOp("throw");
    dispatchWith(() => { throw new Error("dispatch fault"); });
    expect(await leaseOwnerAfter(op, "failed")).toBeNull();
    expect(closingReason(op.id)).toBe("exception:dispatch fault");
  });
});

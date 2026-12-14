/**
 * Chunk C3 — scheduler resource locks (non-blocking) + gpu:0 stamp bridge.
 *
 * The canonical scheduler serializes ops that declare the same `resourceLocks`
 * key — non-blocking (skip + requeue, never awaited) — so two ops that both run
 * on the single local GPU can't contend on it. And the anti-inert bridge: an op
 * routed to the local model provider actually receives ["gpu:0"], stamped at
 * canonicalLoopEntry from provider-matrix's `resourceLocks` capability.
 *
 * Coverage:
 *   (a) two ops each with resourceLocks:["gpu:0"] → only ONE runs at a time;
 *       when the first completes the second launches (release re-pumps).
 *   (b) an op WITHOUT resourceLocks is never gated by a held lock — it runs
 *       concurrently alongside a gpu:0 op.
 *   (c) the bridge: resourceLocksForProvider("local") === ["gpu:0"] (hosted →
 *       []), and canonicalLoopEntry stamps a local-routed op with ["gpu:0"]
 *       while a hosted-routed op stays lock-free.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  canonicalLoopEntry,
  registerAdapterForOp,
  resetCanonicalRuntime,
  resetScheduler,
  awaitIdle,
  resetBus,
  resetLeaseConfig,
  schedulerSnapshot,
  evictWorker,
} from "../src/canonical-loop/index.js";
import { awaitOpState } from "./canonical-loop/harness.js";
import { anyHeld } from "../src/canonical-loop/resource-locks.js";
import { readOp, newOpId } from "../src/ops/op-store.js";
import { bootstrapProviderMatrix, resourceLocksForProvider } from "../src/ops/provider-matrix.js";
import type { Op, OpLane } from "../src/ops/types.js";

import { FakeAdapter, scriptTurn, scriptLongStreamingTurn } from "./canonical-loop/fake-adapter.js";

const OPS_BASE = join(homedir(), ".lax", "operations");
const tracked: string[] = [];
const track = <T extends string>(id: T): T => { tracked.push(id); return id; };

beforeEach(() => {
  process.env.LAX_CANONICAL_LOOP_INTERACTIVE = "1";
  process.env.LAX_CANONICAL_LOOP_BUILD = "1";
  process.env.LAX_CANONICAL_LOOP_BACKGROUND = "1";
  process.env.LAX_CANONICAL_LOOP_IDE = "1";
});

afterEach(async () => {
  await awaitIdle(5_000).catch(() => undefined);
  resetScheduler();
  resetCanonicalRuntime();
  resetBus();
  resetLeaseConfig();
  for (const id of tracked) {
    const dir = join(OPS_BASE, id);
    if (existsSync(dir)) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  tracked.length = 0;
  delete process.env.LAX_CANONICAL_LOOP_INTERACTIVE;
  delete process.env.LAX_CANONICAL_LOOP_BUILD;
  delete process.env.LAX_CANONICAL_LOOP_BACKGROUND;
  delete process.env.LAX_CANONICAL_LOOP_IDE;
});

interface MkOpOpts {
  lane?: OpLane;
  resourceLocks?: string[];
  preferredProvider?: string;
}

function mkOp(label: string, opts: MkOpOpts = {}): Op {
  const lane = opts.lane ?? "interactive";
  const contextPack = (opts.preferredProvider
    ? { routing: { lane, preferredProvider: opts.preferredProvider } }
    : {}) as Op["contextPack"];
  const op: Op = {
    id: track(newOpId(`it12rl_${label}`)),
    type: "freeform",
    task: `resource-lock ${label}`,
    contextPack,
    lane,
    retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [5_000] },
    ownerId: "test-c3-resource-locks",
    visibility: "private",
    status: "pending",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
  };
  if (opts.resourceLocks) op.resourceLocks = opts.resourceLocks;
  return op;
}

async function awaitTerminal(opId: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const op = readOp(opId);
    const s = op?.canonical?.state;
    if (s === "succeeded" || s === "failed" || s === "cancelled") {
      if ((op?.canonical?.leaseOwner ?? null) === null) return;
    }
    if (Date.now() > deadline) {
      throw new Error(`awaitTerminal timed out for ${opId} — state=${s}`);
    }
    await new Promise(r => setTimeout(r, 5));
  }
}

/** An evicted worker no longer owns its op: it stops before its next model
 *  call (the reservation it would take the GPU back from is gone) and lets go
 *  of the lease, leaving the op for the replacement recovery launches. It
 *  never runs the op on to an end of its own. */
async function awaitEvictedWorkerStopped(opId: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const op = readOp(opId);
    if ((op?.canonical?.leaseOwner ?? null) === null) {
      expect(op?.canonical?.state, "an evicted worker must not finish the op itself").toBe("running");
      return;
    }
    if (Date.now() > deadline) throw new Error(`evicted worker for ${opId} never stopped`);
    await new Promise(r => setTimeout(r, 5));
  }
}

// ── (a) two gpu:0 ops serialize; the second launches after the first ────────

describe("scheduler serializes ops that share a resource lock", () => {
  it("two ops each holding gpu:0 never run at once; the second launches when the first releases", async () => {
    // Both on `interactive` (cap 10) with no global-cap config, so the LANE
    // would happily run both at once — the ONLY thing that can serialize them
    // is the shared gpu:0 lock. The scheduler calls an op's factory at the
    // moment it commits a slot to that op, so every launch is observed exactly
    // once. The snapshot is itself under test, so the lease rows the workers
    // write are read alongside it as an independent count of who else is running.
    const a = mkOp("gpuA", { resourceLocks: ["gpu:0"] });
    const b = mkOp("gpuB", { resourceLocks: ["gpu:0"] });
    const launches: { inFlight: number; otherLeases: number }[] = [];
    for (const op of [a, b]) {
      const adapter = new FakeAdapter({
        script: [scriptTurn({ streamChunks: ["x"], text: "ok", terminal: "done" })],
      });
      registerAdapterForOp(op.id, () => {
        launches.push({
          inFlight: schedulerSnapshot().activeCount,
          otherLeases: [a, b].filter(o => o.id !== op.id && (readOp(o.id)?.canonical?.leaseOwner ?? null) !== null).length,
        });
        return adapter;
      });
    }

    canonicalLoopEntry(a);
    canonicalLoopEntry(b);

    // A is still awaiting its factory, holding gpu:0 in a reserved slot with no
    // worker yet; B was skipped behind the lock and sits queued.
    expect(schedulerSnapshot()).toEqual({ queueDepth: 1, activeCount: 1 });

    // Both drain to terminal — the second only runs because releasing the lock
    // re-pumps the scheduler.
    await Promise.all([awaitTerminal(a.id, 10_000), awaitTerminal(b.id, 10_000)]);
    expect(launches).toHaveLength(2);
    const maxInFlight = Math.max(...launches.map(l => l.inFlight));
    const maxOtherLeases = Math.max(...launches.map(l => l.otherLeases));
    expect(maxInFlight, `lock breached: ${maxInFlight} gpu:0 ops in flight at once`).toBeLessThanOrEqual(1);
    expect(maxOtherLeases, "the other gpu:0 op still held its lease as one launched").toBeLessThanOrEqual(0);
    expect(readOp(a.id)?.canonical?.state).toBe("succeeded");
    expect(readOp(b.id)?.canonical?.state).toBe("succeeded");
  });
});

// ── (b) a lock-free op is never gated by a held lock ────────────────────────

describe("a lock-free op is not gated by a held resource lock", () => {
  it("an op without resourceLocks runs concurrently with a gpu:0 op", async () => {
    // The gpu:0 op holds the lock for a while (long stream). A lock-free op on
    // the same lane must launch immediately alongside it — anyHeld(undefined)
    // is false, so the held gpu:0 never blocks it. Both reach `running` at once.
    const gpu = mkOp("gpuHolder", { resourceLocks: ["gpu:0"] });
    const free = mkOp("lockFree");
    for (const op of [gpu, free]) {
      const adapter = new FakeAdapter({
        script: [scriptLongStreamingTurn({ chunkIntervalMs: 20, maxChunks: 60 })],
      });
      registerAdapterForOp(op.id, () => adapter);
    }

    canonicalLoopEntry(gpu);
    canonicalLoopEntry(free);

    await Promise.all([awaitOpState(gpu.id, "running"), awaitOpState(free.id, "running")]);
    expect(readOp(gpu.id)?.canonical?.state).toBe("running");
    expect(readOp(free.id)?.canonical?.state).toBe("running");
  });
});

// ── (c) the anti-inert bridge: local provider → gpu:0, stamped at entry ──────

describe("gpu:0 stamp bridges the local provider through provider-matrix", () => {
  it("resourceLocksForProvider maps the local provider to gpu:0 and hosted to none", () => {
    bootstrapProviderMatrix();
    expect(resourceLocksForProvider("local")).toEqual(["gpu:0"]);
    expect(resourceLocksForProvider("xai")).toEqual([]);
    expect(resourceLocksForProvider("anthropic")).toEqual([]);
    expect(resourceLocksForProvider(undefined)).toEqual([]);
    // The owner's chat takes the GPU per model call (gpu-slots.ts), not for the turn.
    expect(resourceLocksForProvider("local", "interactive")).toEqual([]);
    expect(resourceLocksForProvider("local", "agent")).toEqual(["gpu:0"]);
  });

  it("canonicalLoopEntry stamps a local-routed op with gpu:0 and leaves a hosted op lock-free", async () => {
    bootstrapProviderMatrix();

    const local = mkOp("localRouted", { preferredProvider: "local", lane: "agent" });
    const hosted = mkOp("hostedRouted", { preferredProvider: "xai", lane: "agent" });
    const chat = mkOp("localChat", { preferredProvider: "local" });
    for (const op of [local, hosted, chat]) {
      registerAdapterForOp(
        op.id,
        () => new FakeAdapter({ script: [scriptTurn({ streamChunks: ["x"], text: "ok", terminal: "done" })] }),
      );
    }

    canonicalLoopEntry(local);
    canonicalLoopEntry(hosted);
    canonicalLoopEntry(chat);

    // The stamp lands synchronously in canonicalLoopEntry's writeOp, before the
    // op is pumped — so it's readable immediately, independent of run outcome.
    expect(readOp(local.id)?.resourceLocks).toEqual(["gpu:0"]);
    expect(readOp(hosted.id)?.resourceLocks ?? []).toEqual([]);
    expect(readOp(chat.id)?.resourceLocks ?? []).toEqual([]);

    await Promise.all([awaitTerminal(local.id), awaitTerminal(hosted.id), awaitTerminal(chat.id)]);
    expect(readOp(local.id)?.canonical?.state).toBe("succeeded");
    expect(readOp(hosted.id)?.canonical?.state).toBe("succeeded");
  });
});

// ── (d) recovery/evict path — the leak's actual home ────────────────────────

describe("evicting a resource-lock holder releases the lock (recovery path)", () => {
  it("frees gpu:0 for a queued holder and never double-holds through the handoff", async () => {
    // A holds gpu:0 (long stream, stays running); B (also gpu:0) is submitted
    // and SKIPPED behind the lock. Forcing A through evictWorker — the exact
    // bookkeeping-teardown recovery.ts calls on a lease-lost / crashed worker —
    // must release gpu:0 and re-pump so B launches. If the release ever leaked
    // (e.g. a null op re-read), B would queue forever = permanent local-model
    // deadlock. This is the path the skeptic flagged.
    const a = mkOp("evA", { resourceLocks: ["gpu:0"] });
    const b = mkOp("evB", { resourceLocks: ["gpu:0"] });
    registerAdapterForOp(a.id, () =>
      new FakeAdapter({ script: [scriptLongStreamingTurn({ chunkIntervalMs: 15, maxChunks: 40 })] }));
    // B's launch is the handoff's one observable moment: the adapter factory
    // runs with B's slot reserved, so the count then is B plus anything that
    // still holds gpu:0 — a double-hold would read 2.
    let activeAtLaunchB = -1;
    registerAdapterForOp(b.id, () => {
      activeAtLaunchB = schedulerSnapshot().activeCount;
      return new FakeAdapter({ script: [scriptLongStreamingTurn({ chunkIntervalMs: 15, maxChunks: 25 })] });
    });

    canonicalLoopEntry(a);
    await awaitOpState(a.id, "running");

    // B enqueues + pumps in canonicalLoopEntry, but gpu:0 is held → it is
    // skipped and sits queued, NOT running.
    canonicalLoopEntry(b);
    expect(schedulerSnapshot().queueDepth, "B should be queued behind the lock").toBeGreaterThanOrEqual(1);
    expect(readOp(b.id)?.canonical?.state).not.toBe("running");

    // Evict A. release() runs off the in-memory activeLocks map, so it frees the
    // lock even though A's op dir is untouched here — and would still free it if
    // a real recovery had deleted the dir (the null-readOp path).
    expect(evictWorker(a.id)).toBe(true);

    // B must launch (release + re-pump fired), and at that moment nothing else
    // may hold gpu:0 (no double-hold of the single GPU).
    await awaitOpState(b.id, "running");
    expect(activeAtLaunchB, `double-hold: ${activeAtLaunchB} gpu:0 holders active at B's launch`).toBe(1);

    await awaitTerminal(b.id);
    expect(readOp(b.id)?.canonical?.state).toBe("succeeded");
    await awaitEvictedWorkerStopped(a.id);
  });

  it("leaves gpu:0 free (anyHeld === false) after evicting a lone holder", async () => {
    // Directly observe the released lock: a single gpu:0 holder, no queued
    // contender, so evictWorker's internal re-pump has nothing to re-acquire —
    // the held-set must read empty immediately after eviction.
    const a = mkOp("loneGpu", { resourceLocks: ["gpu:0"] });
    registerAdapterForOp(a.id, () =>
      new FakeAdapter({ script: [scriptLongStreamingTurn({ chunkIntervalMs: 15, maxChunks: 40 })] }));

    canonicalLoopEntry(a);
    await awaitOpState(a.id, "running");
    expect(anyHeld(["gpu:0"]), "holder should be holding gpu:0 while running").toBe(true);

    expect(evictWorker(a.id)).toBe(true);
    expect(anyHeld(["gpu:0"]), "gpu:0 must be free right after eviction").toBe(false);

    await awaitEvictedWorkerStopped(a.id);
  });
});

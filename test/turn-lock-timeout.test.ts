/**
 * Regression suite for tryAcquireOrReplace's async commit-wait + deadlock guard.
 *
 * tryAcquireOrReplace is the high-level chat-route policy. The three behaviors
 * pinned here:
 *   1. No prior turn  -> acquires immediately (reason "no-active").
 *   2. Prior turn in-flight, non-committing -> aborts it, AWAITS the prior
 *      turn's `completion` promise (so fresh session state is read), then
 *      acquires (reason "aborted-non-committing").
 *   3. Prior turn that never releases -> after the 5s bound it force-releases
 *      the stuck slot and acquires anyway (no deadlock).
 *
 * The timeout is hardcoded to 5000ms inside the module (not injectable), so the
 * stuck-turn case uses vitest fake timers to drive the setTimeout race without
 * a real 5s wall-clock wait.
 *
 * The registry is a module-level singleton shared across tests, so every test
 * cleans up its session slot in afterEach.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import {
  tryAcquireOrReplace,
  getTurnRegistry,
  releaseTurn,
  getActiveTurn,
  hasActiveTurn,
  isCurrentTurnWriter,
  markTurnFinishing,
  awaitFinishingTurn,
  isStopping,
  stopTurn,
} from "../src/session/turn-lock.js";
import { persistTurnState } from "../src/routes/chat/run-chat-turn/canonical-run.js";

const registry = getTurnRegistry();
const SESSION = "sess-timeout-test";

afterEach(() => {
  // Always drop the slot so the next test starts clean.
  releaseTurn(SESSION);
  vi.useRealTimers();
});

describe("tryAcquireOrReplace — no prior turn", () => {
  it("acquires immediately with reason no-active", async () => {
    expect(getActiveTurn(SESSION)).toBeNull();

    const ac = new AbortController();
    const decision = await tryAcquireOrReplace(SESSION, ac, "first");

    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe("no-active");
    expect(decision.previous).toBeUndefined();
    expect(getActiveTurn(SESSION)).not.toBeNull();
  });
});

describe("tryAcquireOrReplace — prior turn in flight (non-committing)", () => {
  it("aborts the prior turn, awaits its completion, then acquires", async () => {
    // Seed an in-flight prior turn directly on the registry.
    const priorAc = new AbortController();
    expect(registry.acquireTurn(SESSION, priorAc, "prior")).toBe(true);
    expect(priorAc.signal.aborted).toBe(false);

    const newAc = new AbortController();
    const decisionPromise = tryAcquireOrReplace(SESSION, newAc, "second");

    // The prior turn's controller should be aborted by the replace logic.
    // tryAcquireOrReplace is now awaiting the prior turn's completion promise,
    // which resolves only when the prior handler calls releaseTurn. Simulate
    // that handler finishing its commit.
    expect(priorAc.signal.aborted).toBe(true);
    releaseTurn(SESSION); // settles the completion promise

    const decision = await decisionPromise;
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe("aborted-non-committing");
    expect(decision.previous?.sessionId).toBe(SESSION);

    // The NEW turn now owns the slot (not aborted).
    expect(newAc.signal.aborted).toBe(false);
    expect(getActiveTurn(SESSION)).not.toBeNull();
  });
});

describe("tryAcquireOrReplace — prior turn refuses to release (deadlock guard)", () => {
  it("force-releases the stuck slot after the 5s bound and acquires the new turn", async () => {
    vi.useFakeTimers();

    // A prior turn whose handler never calls releaseTurn -> its completion
    // promise never resolves on its own.
    const priorAc = new AbortController();
    expect(registry.acquireTurn(SESSION, priorAc, "stuck")).toBe(true);

    const newAc = new AbortController();
    const decisionPromise = tryAcquireOrReplace(SESSION, newAc, "rescue");

    // The prior turn is aborted, but its completion never settles. The function
    // is parked on Promise.race([completion, setTimeout(5000)]). Drive the fake
    // clock past the bound; advanceTimersByTimeAsync also flushes the resolved
    // microtasks so the race settles.
    expect(priorAc.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5001);

    const decision = await decisionPromise;
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe("aborted-non-committing");

    // No deadlock: the new turn holds the slot and is not aborted.
    expect(newAc.signal.aborted).toBe(false);
    expect(getActiveTurn(SESSION)).not.toBeNull();
  });
});

// CM-5: after a force-release the still-alive wedged turn must NOT be able to
// persist — it would full-rewrite the jsonl from its stale in-memory messages
// and erase the rescue turn's rows ("agent forgot what I just said").
describe("write-generation guard — force-released turn becomes a stale writer", () => {
  it("marks the wedged prior turn stale once the rescue turn acquires the slot", async () => {
    vi.useFakeTimers();

    const priorAc = new AbortController();
    expect(registry.acquireTurn(SESSION, priorAc, "stuck")).toBe(true);
    // While it holds the slot it IS the legitimate writer.
    expect(isCurrentTurnWriter(SESSION, priorAc.signal)).toBe(true);

    const newAc = new AbortController();
    const decisionPromise = tryAcquireOrReplace(SESSION, newAc, "rescue");
    await vi.advanceTimersByTimeAsync(5001); // force-release fires
    const decision = await decisionPromise;
    expect(decision.allowed).toBe(true);

    // The rescue turn is now the sole current writer; the wedged turn is stale.
    expect(isCurrentTurnWriter(SESSION, newAc.signal)).toBe(true);
    expect(isCurrentTurnWriter(SESSION, priorAc.signal)).toBe(false);

    // Staleness survives the rescue turn's own release — the wedged turn can
    // outlive it, so the generation record must not be cleared on release.
    releaseTurn(SESSION);
    expect(isCurrentTurnWriter(SESSION, priorAc.signal)).toBe(false);
  });

  it("normal abort-replace: the prior turn stays current through its salvage window", async () => {
    const priorAc = new AbortController();
    expect(registry.acquireTurn(SESSION, priorAc, "prior")).toBe(true);

    const newAc = new AbortController();
    const decisionPromise = tryAcquireOrReplace(SESSION, newAc, "second");

    // The prior handler's salvage/persist runs HERE — after abort, before its
    // releaseTurn. It must still count as current (interrupted salvage is a
    // feature, not a clobber: the new turn hasn't acquired yet).
    expect(priorAc.signal.aborted).toBe(true);
    expect(isCurrentTurnWriter(SESSION, priorAc.signal)).toBe(true);

    releaseTurn(SESSION);
    await decisionPromise;
    expect(isCurrentTurnWriter(SESSION, priorAc.signal)).toBe(false);
    expect(isCurrentTurnWriter(SESSION, newAc.signal)).toBe(true);
  });

  it("signals the registry never tagged are allowed (non-lock-managed writers)", () => {
    const foreign = new AbortController();
    expect(isCurrentTurnWriter(SESSION, foreign.signal)).toBe(true);
    expect(isCurrentTurnWriter(undefined, foreign.signal)).toBe(true);
    expect(isCurrentTurnWriter(SESSION, undefined)).toBe(true);
  });

  it("persistTurnState from the stale wedged turn is a no-op — the rescue turn's history survives", async () => {
    vi.useFakeTimers();

    const priorAc = new AbortController();
    expect(registry.acquireTurn(SESSION, priorAc, "stuck")).toBe(true);

    const newAc = new AbortController();
    const decisionPromise = tryAcquireOrReplace(SESSION, newAc, "rescue");
    await vi.advanceTimersByTimeAsync(5001);
    expect((await decisionPromise).allowed).toBe(true);
    vi.useRealTimers();

    // The rescue turn has written its rows; the wedged turn now un-wedges
    // with a STALE in-memory copy that predates them.
    const staleSession = { messages: [] as unknown[], updatedAt: 0 } as never;
    const saveSession = vi.fn();
    const ctx = { saveSession, memoryManager: { persistTurn: vi.fn(async () => {}) } } as never;

    await persistTurnState({
      canonicalOpId: "",
      message: "old wedged request",
      assistantText: "old wedged reply",
      session: staleSession,
      ctx,
      sessionId: SESSION,
      images: [],
      interrupted: true,
      abortSignal: priorAc.signal,
    });

    // Refused: no rewrite of session.messages, no jsonl save.
    expect((staleSession as unknown as { messages: unknown[] }).messages).toHaveLength(0);
    expect(saveSession).not.toHaveBeenCalled();

    // Sanity: the SAME persist from the current (rescue) writer is allowed.
    await persistTurnState({
      canonicalOpId: "",
      message: "rescue request",
      assistantText: "rescue reply",
      session: staleSession,
      ctx,
      sessionId: SESSION,
      images: [],
      interrupted: false,
      abortSignal: newAc.signal,
    });
    expect((staleSession as unknown as { messages: unknown[] }).messages.length).toBeGreaterThan(0);
    expect(saveSession).toHaveBeenCalledTimes(1);
  });
});

// C3.1: chat-ws/message-router.ts routes injects on this bit, because the
// ops-layer signals it used to trust (sessionOps, pendingChatHandlers) both go
// idle while a turn is still live. So the registry's answer must stay TRUE for
// exactly as long as that turn can still be aborted or replaced — the whole
// salvage window included.
describe("hasActiveTurn — the busy bit the inject router routes on", () => {
  it("is false when idle, true from acquire through the salvage window, false after release", () => {
    expect(hasActiveTurn(SESSION)).toBe(false);

    const ac = new AbortController();
    expect(registry.acquireTurn(SESSION, ac, "live")).toBe(true);
    expect(hasActiveTurn(SESSION)).toBe(true);

    // Salvage: aborted (or its op already terminal) but the handler is still
    // persisting. abortTurn deliberately keeps the entry so the next turn can
    // await the commit — and an inject landing here must queue rather than
    // start the takeover turn that would kill this one.
    expect(registry.abortTurn(SESSION)).toBe(true);
    expect(hasActiveTurn(SESSION)).toBe(true);
    expect(getActiveTurn(SESSION)).not.toBeNull();

    releaseTurn(SESSION);
    expect(hasActiveTurn(SESSION)).toBe(false);
  });
});

describe("tryAcquireOrReplace — prior turn already committed", () => {
  it("refuses with details and leaves the prior turn untouched", async () => {
    const priorAc = new AbortController();
    expect(registry.acquireTurn(SESSION, priorAc, "committed")).toBe(true);
    // Drive it to a committed state via a real committing tool call.
    // `bash` is a committing-risk tool per committing-tool-check.
    registry.markIteration(SESSION, ["bash"]);
    expect(getActiveTurn(SESSION)?.hasCommitted).toBe(true);

    const newAc = new AbortController();
    const decision = await tryAcquireOrReplace(SESSION, newAc, "blocked");

    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("refused-committing");
    expect(decision.previous?.hasCommitted).toBe(true);

    // Prior turn is NOT aborted; new controller did not take the slot.
    expect(priorAc.signal.aborted).toBe(false);
    expect(newAc.signal.aborted).toBe(false);
  });
});

// 2026-12-15: the W-9 turn had sent a file and a text (committing), told the
// phone it was done, then held the slot ~2 s while it saved. The owner's next
// message landed in that window and was refused as "still running". A turn that
// is only saving is waited for: never refused, never aborted.
describe("tryAcquireOrReplace — prior turn is finishing (done sent, still saving)", () => {
  it("waits for a committing turn's save instead of refusing, then acquires", async () => {
    const priorAc = new AbortController();
    expect(registry.acquireTurn(SESSION, priorAc, "committed")).toBe(true);
    registry.markIteration(SESSION, ["bash"]);
    markTurnFinishing(SESSION, priorAc.signal);
    expect(getActiveTurn(SESSION)?.finishing).toBe(true);

    const newAc = new AbortController();
    let settled = false;
    const decisionPromise = tryAcquireOrReplace(SESSION, newAc, "next").then(d => { settled = true; return d; });
    await Promise.resolve();
    expect(settled).toBe(false); // still waiting on the save
    expect(priorAc.signal.aborted).toBe(false);

    releaseTurn(SESSION); // the save finished
    const decision = await decisionPromise;
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe("no-active");
    expect(priorAc.signal.aborted).toBe(false);
    expect(isCurrentTurnWriter(SESSION, newAc.signal)).toBe(true);
  });

  it("never aborts a non-committing turn's save", async () => {
    const priorAc = new AbortController();
    expect(registry.acquireTurn(SESSION, priorAc, "prior")).toBe(true);
    markTurnFinishing(SESSION, priorAc.signal);

    const decisionPromise = tryAcquireOrReplace(SESSION, new AbortController(), "next");
    await Promise.resolve();
    expect(priorAc.signal.aborted).toBe(false);
    releaseTurn(SESSION);
    expect((await decisionPromise).reason).toBe("no-active");
    expect(priorAc.signal.aborted).toBe(false);
  });

  it("a committing turn whose save never ends is still refused after the bound", async () => {
    vi.useFakeTimers();
    const priorAc = new AbortController();
    expect(registry.acquireTurn(SESSION, priorAc, "wedged")).toBe(true);
    registry.markIteration(SESSION, ["bash"]);
    markTurnFinishing(SESSION, priorAc.signal);

    const decisionPromise = tryAcquireOrReplace(SESSION, new AbortController(), "next");
    await vi.advanceTimersByTimeAsync(5001);
    const decision = await decisionPromise;
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("refused-committing");
    expect(priorAc.signal.aborted).toBe(false);
  });

  it("only the turn that owns the signal is marked", () => {
    const ac = new AbortController();
    expect(registry.acquireTurn(SESSION, ac, "live")).toBe(true);
    markTurnFinishing(SESSION, new AbortController().signal); // a force-released predecessor
    expect(getActiveTurn(SESSION)?.finishing).toBe(false);
  });

  it("awaitFinishingTurn does not wait on a turn still doing model work", async () => {
    vi.useFakeTimers();
    expect(registry.acquireTurn(SESSION, new AbortController(), "live")).toBe(true);
    let done = false;
    void awaitFinishingTurn(SESSION).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);
    expect(hasActiveTurn(SESSION)).toBe(true);
  });
});

// Two messages waited on one turn. Both woke when it ended, and the later took
// the first's fresh turn for the stuck one: it freed its slot under it, both
// ran, and the first's save was refused, its message answered and never kept.
describe("tryAcquireOrReplace — several waiting on one turn", () => {
  /** A turn that ends a moment after it is aborted, as one that saves its work does. */
  const turn = (order: string[], name: string) => {
    const ac = new AbortController();
    const ran = tryAcquireOrReplace(SESSION, ac, name).then((decision) => {
      expect(decision.allowed).toBe(true);
      order.push(`${name} starts`);
      expect(registry.holder(SESSION)?.abortController).toBe(ac); // the slot is its own
      return new Promise<void>((done) => {
        const wind = () => setTimeout(() => {
          order.push(`${name} saved ${isCurrentTurnWriter(SESSION, ac.signal)}`);
          releaseTurn(SESSION, ac.signal);
          done();
        }, 20);
        if (ac.signal.aborted) wind(); else ac.signal.addEventListener("abort", wind, { once: true });
      });
    });
    return { ac, ran };
  };

  it("one runs at a time, and each may save", async () => {
    const order: string[] = [];
    const running = turn(order, "running");
    await Promise.resolve();
    const [a, b, c] = ["a", "b", "c"].map((name) => turn(order, name));
    await Promise.all([running.ran, a.ran, b.ran]);
    await vi.waitFor(() => expect(order).toHaveLength(7));
    expect(order).toEqual(["running starts", "running saved true", "a starts", "a saved true", "b starts", "b saved true", "c starts"]);
    expect(c.ac.signal.aborted).toBe(false);
  });

  it("a turn given up as stuck does not free its successor's slot when it ends late", async () => {
    vi.useFakeTimers();
    const stuck = new AbortController();
    registry.acquireTurn(SESSION, stuck, "stuck");
    const next = new AbortController();
    const decision = tryAcquireOrReplace(SESSION, next, "next");
    await vi.advanceTimersByTimeAsync(5001);
    expect((await decision).allowed).toBe(true);
    releaseTurn(SESSION, stuck.signal);
    expect(registry.holder(SESSION)?.abortController).toBe(next);
  });
});

describe("stopTurn — the user's Stop", () => {
  it("keeps the slot until the turn is saved, and refuses no message meanwhile, whatever it had done", async () => {
    const stopped = new AbortController();
    registry.acquireTurn(SESSION, stopped, "stopped");
    registry.markIteration(SESSION, ["bash"]); // committed
    expect(stopTurn(SESSION)).toBe(true);
    expect(stopped.signal.aborted).toBe(true);
    expect(isStopping(SESSION)).toBe(true);
    const next = new AbortController();
    let started = false;
    const decision = tryAcquireOrReplace(SESSION, next, "next").then((d) => { started = true; return d; });
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toBe(false);
    expect(isCurrentTurnWriter(SESSION, stopped.signal)).toBe(true);
    releaseTurn(SESSION, stopped.signal);
    expect((await decision).allowed).toBe(true);
    expect(isStopping(SESSION)).toBe(false);
  });

  it("frees the chat of a turn that never ends", async () => {
    vi.useFakeTimers();
    registry.acquireTurn(SESSION, new AbortController(), "stuck");
    stopTurn(SESSION);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(hasActiveTurn(SESSION)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(hasActiveTurn(SESSION)).toBe(false);
  });
});

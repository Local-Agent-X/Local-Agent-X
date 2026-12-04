// A turn started during a manual compact waits for it, then runs.
import { describe, expect, it } from "vitest";
import { holdTurnsDuring, isCompactionHeld, settleCompaction } from "./compaction-hold.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("compaction hold", () => {
  it("holds a turn until the compact finishes", async () => {
    const work = deferred();
    const order: string[] = [];
    const compact = holdTurnsDuring("s1", async () => { await work.promise; order.push("compacted"); });
    expect(isCompactionHeld("s1")).toBe(true);
    const turn = settleCompaction("s1").then(() => order.push("turn"));
    await Promise.resolve();
    expect(order).toEqual([]);
    work.resolve();
    await Promise.all([compact, turn]);
    expect(order).toEqual(["compacted", "turn"]);
    expect(isCompactionHeld("s1")).toBe(false);
  });

  it("releases the turn when the compact fails", async () => {
    const work = deferred();
    const compact = holdTurnsDuring("s2", () => work.promise);
    const turn = settleCompaction("s2");
    work.reject(new Error("summary failed"));
    await expect(compact).rejects.toThrow("summary failed");
    await turn;
    expect(isCompactionHeld("s2")).toBe(false);
  });

  it("never waits when nothing is compacting, nor past the cap", async () => {
    await settleCompaction("idle");
    const never = holdTurnsDuring("s3", () => new Promise<void>(() => {}));
    void never;
    const started = Date.now();
    await settleCompaction("s3", 20);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("holds only its own session", async () => {
    const work = deferred();
    const compact = holdTurnsDuring("s4", () => work.promise);
    expect(isCompactionHeld("other")).toBe(false);
    await settleCompaction("other");
    work.resolve();
    await compact;
  });
});

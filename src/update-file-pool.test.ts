import { describe, expect, it } from "vitest";

import { forEachFile } from "./update-file-pool.js";

const tick = () => new Promise((r) => setTimeout(r, 1));

describe("forEachFile", () => {
  it("keeps at most `workers` items in flight and does every item once", async () => {
    let inFlight = 0, peak = 0;
    const seen: number[] = [];
    await forEachFile(Array.from({ length: 40 }, (_, i) => i), async (n) => {
      peak = Math.max(peak, ++inFlight);
      await tick();
      seen.push(n);
      inFlight--;
    }, 5);
    expect(peak).toBe(5);
    expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i));
  });

  it("starts nothing after a failure, lets in-flight work finish, then throws it", async () => {
    const started: number[] = [];
    let finished = 0;
    await expect(forEachFile(Array.from({ length: 40 }, (_, i) => i), async (n) => {
      started.push(n);
      await tick();
      if (n === 2) throw new Error("disk full");
      finished++;
    }, 4)).rejects.toThrow("disk full");
    expect(started.length).toBeLessThan(10);
    expect(finished).toBe(started.length - 1);
  });

  it("handles an empty list", async () => {
    await expect(forEachFile([], async () => { throw new Error("never"); })).resolves.toBeUndefined();
  });
});

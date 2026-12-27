/** A wait runs its time, and a stop ends it at once, whether the stop came during the wait or before it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sleep } from "./time.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("sleep", () => {
  it("runs its full time when nothing stops it, and lets go of the signal", async () => {
    const stop = new AbortController();
    const removed = vi.spyOn(stop.signal, "removeEventListener");
    let done = false;
    const p = sleep(1000, stop.signal).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("ends when its signal stops, leaving no timer", async () => {
    const stop = new AbortController();
    const p = sleep(1000, stop.signal);
    expect(vi.getTimerCount()).toBe(1);
    stop.abort();
    await p;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns at once when its signal stopped before it began", async () => {
    const p = sleep(1000, AbortSignal.abort());
    expect(vi.getTimerCount()).toBe(0);
    await p;
  });
});

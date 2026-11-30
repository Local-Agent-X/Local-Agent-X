// The clock canonicalFetch runs under. With no idle timeout it is the old
// whole-request deadline; with one, a headers deadline then an idle timer the
// caller's reads restart. Every way a request ends leaves no timer behind.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReadableStream, type ReadableStreamDefaultController } from "node:stream/web";
import { fetchDeadline } from "./fetch-deadline.js";

/** A body the test feeds by hand. */
function source(): { body: ReadableStream<Uint8Array>; push: (s: string) => void; end: () => void } {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
  return { body, push: (s) => ctl.enqueue(new TextEncoder().encode(s)), end: () => ctl.close() };
}

function reasonName(signal: AbortSignal): string | undefined {
  return (signal.reason as Error | undefined)?.name;
}

describe("fetchDeadline without an idle timeout", () => {
  it("is the whole-request deadline: it aborts with a TimeoutError and leaves the body as it is", async () => {
    const d = fetchDeadline(50, undefined);
    expect(d.watchBody(source().body)).toBeNull();
    await new Promise((r) => setTimeout(r, 120));
    expect(d.signal.aborted).toBe(true);
    expect(reasonName(d.signal)).toBe("TimeoutError");
  });

  it("carries the caller's abort", () => {
    const caller = new AbortController();
    const d = fetchDeadline(10_000, undefined, caller.signal);
    caller.abort(new Error("tool deadline"));
    expect(d.signal.aborted).toBe(true);
    expect((d.signal.reason as Error).message).toBe("tool deadline");
  });

  it("refuses an idle timeout that is not a positive number of ms", () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => fetchDeadline(1_000, bad)).toThrow(RangeError);
    }
  });
});

describe("fetchDeadline with an idle timeout", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("aborts with a TimeoutError when no headers arrive by the deadline, and clears its timer", () => {
    const d = fetchDeadline(1_000, 5_000);
    vi.advanceTimersByTime(999);
    expect(d.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(d.signal.aborted).toBe(true);
    expect(reasonName(d.signal)).toBe("TimeoutError");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lives past the headers deadline while the caller reads chunks inside the idle timeout", async () => {
    const d = fetchDeadline(1_000, 3_000);
    const src = source();
    const reader = d.watchBody(src.body)!.getReader();
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(2_000);
      src.push(`chunk ${i}`);
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(`chunk ${i}`);
    }
    expect(d.signal.aborted).toBe(false);
    src.end();
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts with a TimeoutError when no chunk is read for the idle timeout, and clears its timer", async () => {
    const d = fetchDeadline(1_000, 3_000);
    const src = source();
    const reader = d.watchBody(src.body)!.getReader();
    src.push("first");
    await reader.read();
    vi.advanceTimersByTime(2_999);
    expect(d.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(d.signal.aborted).toBe(true);
    expect(reasonName(d.signal)).toBe("TimeoutError");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the caller's abort clears every timer, before the headers or during the body", () => {
    const before = new AbortController();
    fetchDeadline(1_000, 3_000, before.signal);
    expect(vi.getTimerCount()).toBe(1);
    before.abort();
    expect(vi.getTimerCount()).toBe(0);

    const during = new AbortController();
    const d = fetchDeadline(1_000, 3_000, during.signal);
    d.watchBody(source().body);
    expect(vi.getTimerCount()).toBe(1);
    during.abort();
    expect(d.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a request that failed before a response, a body the caller cancels, and no body at all leave no timer", async () => {
    fetchDeadline(1_000, 3_000).cancel();
    expect(vi.getTimerCount()).toBe(0);

    const cancelled = fetchDeadline(1_000, 3_000);
    await cancelled.watchBody(source().body)!.cancel("done with it");
    expect(vi.getTimerCount()).toBe(0);
    expect(cancelled.signal.aborted).toBe(false);

    expect(fetchDeadline(1_000, 3_000).watchBody(null)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a source body that errors clears the timer and hands the caller the error", async () => {
    const d = fetchDeadline(1_000, 3_000);
    const failing = new ReadableStream<Uint8Array>({ pull() { throw new Error("socket reset"); } });
    await expect(d.watchBody(failing)!.getReader().read()).rejects.toThrow("socket reset");
    expect(vi.getTimerCount()).toBe(0);
  });
});

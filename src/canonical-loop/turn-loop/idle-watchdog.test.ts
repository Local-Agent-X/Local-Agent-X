import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdleWatchdog, readIdleTimeoutMs } from "./idle-watchdog.js";

const KEY = "LAX_CANONICAL_IDLE_TIMEOUT_MS";

describe("readIdleTimeoutMs", () => {
  const original = process.env[KEY];
  afterEach(() => {
    if (original === undefined) delete process.env[KEY];
    else process.env[KEY] = original;
  });

  it("returns the 600s default when unset", () => {
    delete process.env[KEY];
    expect(readIdleTimeoutMs()).toBe(600000);
  });

  it("honors a valid positive override", () => {
    process.env[KEY] = "120000";
    expect(readIdleTimeoutMs()).toBe(120000);
  });

  it("falls back to the default on a malformed (NaN) override instead of returning NaN", () => {
    // Pre-fix: bare parseInt("abc",10) => NaN, setTimeout(cb, NaN) fires
    // immediately and the re-arm guard is always false => every turn aborts
    // as 'stalled' in ms.
    process.env[KEY] = "abc";
    const v = readIdleTimeoutMs();
    expect(Number.isNaN(v)).toBe(false);
    expect(v).toBe(600000);
  });

  it("falls back to the default on a non-positive override", () => {
    process.env[KEY] = "0";
    expect(readIdleTimeoutMs()).toBe(600000);
    process.env[KEY] = "-5";
    expect(readIdleTimeoutMs()).toBe(600000);
  });
});

describe("createIdleWatchdog", () => {
  const IDLE_MS = 1_000;
  const original = process.env[KEY];

  // The watchdog reads Date.now() as well as arming a timer; the default fake
  // timers move both together.
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    if (original === undefined) delete process.env[KEY];
    else process.env[KEY] = original;
  });

  /** Reports once every `everyMs`, `times` times, ending on a report. */
  function reportEvery(watchdog: { noteActivity(): void }, everyMs: number, times: number): void {
    for (let i = 0; i < times; i++) {
      vi.advanceTimersByTime(everyMs);
      watchdog.noteActivity();
    }
  }

  it("never times out while reports keep arriving inside the idle window", () => {
    const onTimeout = vi.fn();
    const watchdog = createIdleWatchdog({ idleMs: IDLE_MS, onTimeout });
    reportEvery(watchdog, 900, 10);
    expect(onTimeout).not.toHaveBeenCalled();
    watchdog.disarm();
  });

  // A report only records the time; it does not move the running timer. When
  // that timer finds a recent report it waits another full idleMs, so a stall
  // is noticed between idleMs and 2 x idleMs after the last report, depending
  // on where in the timer's cycle that report fell. Only the window is promised.
  it.each([
    ["just after the timer was armed", 1, 1],
    ["midway through the timer's cycle", 500, 1],
    ["just before the timer is due", 999, 1],
    ["in a later cycle", 800, 4],
  ])("times out once, within one to two idle windows of a last report %s", (_when, everyMs, times) => {
    const firedAt: number[] = [];
    const watchdog = createIdleWatchdog({ idleMs: IDLE_MS, onTimeout: () => firedAt.push(Date.now()) });
    reportEvery(watchdog, everyMs, times);
    const lastReportAt = Date.now();

    vi.advanceTimersByTime(IDLE_MS * 10);

    expect(firedAt).toHaveLength(1);
    expect(firedAt[0] - lastReportAt).toBeGreaterThanOrEqual(IDLE_MS);
    expect(firedAt[0] - lastReportAt).toBeLessThanOrEqual(IDLE_MS * 2);
  });

  it("times out at the idle limit when nothing is ever reported", () => {
    const onTimeout = vi.fn();
    createIdleWatchdog({ idleMs: IDLE_MS, onTimeout });
    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(onTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("never times out once disarmed before the deadline", () => {
    const onTimeout = vi.fn();
    const watchdog = createIdleWatchdog({ idleMs: IDLE_MS, onTimeout });
    vi.advanceTimersByTime(IDLE_MS - 1);
    watchdog.disarm();
    vi.advanceTimersByTime(IDLE_MS * 100);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("never times out once disarmed after earlier activity kept it waiting", () => {
    const onTimeout = vi.fn();
    const watchdog = createIdleWatchdog({ idleMs: IDLE_MS, onTimeout });
    reportEvery(watchdog, 900, 3);
    watchdog.disarm();
    vi.advanceTimersByTime(IDLE_MS * 100);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("fires once and stops, even when nobody disarms it and a late report arrives", () => {
    const onTimeout = vi.fn();
    const watchdog = createIdleWatchdog({ idleMs: IDLE_MS, onTimeout });
    vi.advanceTimersByTime(IDLE_MS);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    watchdog.noteActivity();
    vi.advanceTimersByTime(IDLE_MS * 100);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets a reply that streams for 30 minutes finish under the default limit", () => {
    delete process.env[KEY];
    const onTimeout = vi.fn();
    const watchdog = createIdleWatchdog({ idleMs: readIdleTimeoutMs(), onTimeout });
    reportEvery(watchdog, 30_000, 60);
    expect(onTimeout).not.toHaveBeenCalled();
    watchdog.disarm();
  });
});

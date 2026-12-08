// The screen glow's pacing (computer-control-glow.ts): on at the first mouse or
// keyboard action, held across back-to-back actions, off GLOW_IDLE_MS after the
// last one, off at once on the panic hotkey, and off after a failed action too.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLOW_IDLE_MS, _setControlGlowSignalForTest, endControlGlow, withControlGlow } from "./computer-control-glow.js";

let sent: boolean[];

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  _setControlGlowSignalForTest((active) => { sent.push(active); });
});

afterEach(() => {
  _setControlGlowSignalForTest(null);
  vi.useRealTimers();
});

describe("the screen glow while the agent drives the mouse and keyboard", () => {
  it("comes on with the first action and goes off a while after the last", async () => {
    await withControlGlow(async () => "clicked");
    expect(sent).toEqual([true]);
    vi.advanceTimersByTime(GLOW_IDLE_MS - 1);
    expect(sent).toEqual([true]);
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([true, false]);
  });

  it("stays on, signalled once, across actions that follow each other", async () => {
    await withControlGlow(async () => undefined);
    vi.advanceTimersByTime(GLOW_IDLE_MS - 100);
    await withControlGlow(async () => undefined);
    vi.advanceTimersByTime(GLOW_IDLE_MS - 100);
    expect(sent).toEqual([true]);
    vi.advanceTimersByTime(100);
    expect(sent).toEqual([true, false]);
  });

  it("does not go off while an action is still running", async () => {
    let finish!: () => void;
    const slow = withControlGlow(() => new Promise<void>((r) => { finish = r; }));
    vi.advanceTimersByTime(GLOW_IDLE_MS * 3);
    expect(sent).toEqual([true]);
    finish();
    await slow;
    vi.advanceTimersByTime(GLOW_IDLE_MS);
    expect(sent).toEqual([true, false]);
  });

  it("goes off at once on the panic hotkey, and stays off", async () => {
    await withControlGlow(async () => undefined);
    endControlGlow();
    expect(sent).toEqual([true, false]);
    vi.advanceTimersByTime(GLOW_IDLE_MS * 2);
    expect(sent).toEqual([true, false]);
  });

  it("goes off after an action that failed, and passes the failure on", async () => {
    await expect(withControlGlow(async () => { throw new Error("no permission"); })).rejects.toThrow("no permission");
    vi.advanceTimersByTime(GLOW_IDLE_MS);
    expect(sent).toEqual([true, false]);
  });
});

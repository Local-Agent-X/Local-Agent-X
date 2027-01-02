/**
 * A press that holds its keys (input-driver.ts pressKeys `holdMs`): the keys
 * stay down for the hold, a chord holds together, a stop ends the hold early,
 * and every key is released either way.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const events: string[] = [];
// Whose window is in front on the machine running this is not its business (own-windows.test.ts).
vi.mock("./own-windows.js", async (orig) => ({
  ...(await orig<typeof import("./own-windows.js")>()),
  refuseKeysToOwnWindow: async () => {}, refusePressOnOwnWindow: async () => {},
}));
vi.mock("@nut-tree-fork/nut-js", () => ({
  Key: { Right: 1, Space: 2, Return: 3 },
  mouse: { config: {} },
  keyboard: {
    config: {},
    pressKey: vi.fn(async (k: number) => { events.push(`down ${k}`); }),
    releaseKey: vi.fn(async (k: number) => { events.push(`up ${k}`); }),
  },
}));
vi.mock("./computer-control-glow.js", () => ({ withControlGlow: (f: () => Promise<unknown>) => f() }));

// The driver runs only on Windows and the Mac; Windows needs no permission.
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { value: "win32" });
afterAll(() => { Object.defineProperty(process, "platform", platform); });

const { pressKeys } = await import("./input-driver.js");
const { MAX_HOLD_MS } = await import("../browser/key-press.js");
const { computerTool, holdOf } = await import("./input-tools.js");

beforeEach(() => { events.length = 0; });

describe("pressKeys with a hold", () => {
  it("keeps the keys down for the hold, then releases them", async () => {
    vi.useFakeTimers();
    try {
      const done = pressKeys(["right"], undefined, 1500);
      await vi.advanceTimersByTimeAsync(6); // the library's pause before a key
      expect(events).toEqual(["down 1"]);
      await vi.advanceTimersByTimeAsync(1400);
      expect(events).toEqual(["down 1"]);
      await vi.advanceTimersByTimeAsync(100);
      await done;
      expect(events).toEqual(["down 1", "up 1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a chord together and releases it last key first", async () => {
    await pressKeys(["right", "space"], undefined, 5);
    expect(events).toEqual(["down 1", "down 2", "up 2", "up 1"]);
  });

  it("ends the hold when stopped, and still releases every key", async () => {
    const stop = new AbortController();
    const done = pressKeys(["right"], stop.signal, 60_000);
    await vi.waitFor(() => expect(events).toEqual(["down 1"]), { interval: 2 });
    stop.abort();
    await expect(done).rejects.toThrow();
    expect(events).toEqual(["down 1", "up 1"]);
  });

  it("taps without a hold, as before", async () => {
    await pressKeys(["enter"]);
    expect(events).toEqual(["down 3", "up 3"]);
  });
});

describe("computer press hold_ms", () => {
  it("says what it held and for how long", async () => {
    const r = await computerTool.execute({ action: "press", keys: ["right"], hold_ms: 5, _sessionId: "drive-1" });
    expect(r.content).toMatch(/^Held right for 5 ms\./);
  });

  it("refuses a hold past the cap or below zero, pressing nothing", async () => {
    const r = await computerTool.execute({ action: "press", keys: ["right"], hold_ms: MAX_HOLD_MS + 1, _sessionId: "drive-1" });
    expect(r.isError).toBe(true);
    expect(events).toEqual([]);
    expect(holdOf(-1)).toMatch(/0 or more/);
    expect(holdOf(undefined)).toBe(0);
    expect(holdOf("250")).toBe(250);
  });
});

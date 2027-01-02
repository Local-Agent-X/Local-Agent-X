/**
 * A timed key sequence (key-sequence.ts) becomes key edges in play order, and
 * the driver (input-driver.ts playKeyEdges) plays them at their moments,
 * holding a key two steps share until the last lets go, and releasing
 * everything when stopped.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const events: Array<{ t: number; e: string }> = [];
let t0 = 0;
vi.mock("@nut-tree-fork/nut-js", () => ({
  Key: { Right: 1, Space: 2, LeftShift: 3 },
  mouse: { config: {} },
  keyboard: {
    config: {},
    pressKey: vi.fn(async (k: number) => { events.push({ t: Date.now() - t0, e: `down ${k}` }); }),
    releaseKey: vi.fn(async (k: number) => { events.push({ t: Date.now() - t0, e: `up ${k}` }); }),
  },
}));
// Whose window is in front on the machine running this is not its business (own-windows.test.ts).
vi.mock("./own-windows.js", async (orig) => ({
  ...(await orig<typeof import("./own-windows.js")>()),
  refuseKeysToOwnWindow: async () => {}, refusePressOnOwnWindow: async () => {},
}));
vi.mock("./computer-control-glow.js", () => ({ withControlGlow: (f: () => Promise<unknown>) => f() }));

// The driver runs only on Windows and the Mac; Windows needs no permission.
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { value: "win32" });
afterAll(() => { Object.defineProperty(process, "platform", platform); });

const { playKeyEdges } = await import("./input-driver.js");
const { sequenceEdges, MAX_SEQUENCE_MS, MAX_SEQUENCE_STEPS, SEQUENCE_TAP_MS } = await import("./key-sequence.js");
const { computerTool } = await import("./input-tools.js");

beforeEach(() => { events.length = 0; t0 = Date.now(); });

describe("sequenceEdges", () => {
  it("turns overlapping steps into edges in time order", () => {
    const edges = sequenceEdges([
      { keys: ["right"], at_ms: 0, hold_ms: 1200 },
      { keys: ["space"], at_ms: 400 },
      { keys: ["space"], at_ms: 900, hold_ms: 100 },
    ]);
    expect(edges).toEqual([
      { at: 0, key: "right", down: true },
      { at: 400, key: "space", down: true },
      { at: 400 + SEQUENCE_TAP_MS, key: "space", down: false },
      { at: 900, key: "space", down: true },
      { at: 1000, key: "space", down: false },
      { at: 1200, key: "right", down: false },
    ]);
  });

  it("puts a chord down in order and up in reverse", () => {
    expect(sequenceEdges([{ keys: ["shift", "right"], at_ms: 0, hold_ms: 10 }])).toEqual([
      { at: 0, key: "shift", down: true },
      { at: 0, key: "right", down: true },
      { at: 10, key: "right", down: false },
      { at: 10, key: "shift", down: false },
    ]);
  });

  it("lets a key go before pressing it again at the same moment", () => {
    const edges = sequenceEdges([{ keys: ["space"], at_ms: 0, hold_ms: 100 }, { keys: ["space"], at_ms: 100 }]);
    expect(typeof edges !== "string" && edges.slice(1, 3)).toEqual([
      { at: 100, key: "space", down: false },
      { at: 100, key: "space", down: true },
    ]);
  });

  it("refuses what it cannot play, saying why", () => {
    expect(sequenceEdges([])).toMatch(/list/);
    expect(sequenceEdges([{ keys: [] }])).toMatch(/no keys/);
    expect(sequenceEdges([{ keys: ["a"], at_ms: -1 }])).toMatch(/at_ms/);
    expect(sequenceEdges([{ keys: ["a"], hold_ms: 0 }])).toMatch(/hold_ms/);
    expect(sequenceEdges([{ keys: ["a"], at_ms: MAX_SEQUENCE_MS }])).toMatch(/at most/);
    expect(sequenceEdges(Array.from({ length: MAX_SEQUENCE_STEPS + 1 }, () => ({ keys: ["a"] })))).toMatch(/at most/);
  });
});

describe("playKeyEdges", () => {
  it("plays each edge at its moment, and holds a shared key until the last step lets go", async () => {
    await playKeyEdges([
      { at: 0, key: "right", down: true },
      { at: 0, key: "right", down: true },
      { at: 30, key: "right", down: false },
      { at: 60, key: "right", down: false },
    ]);
    expect(events.map((x) => x.e)).toEqual(["down 1", "up 1"]);
    expect(events[1].t).toBeGreaterThanOrEqual(55);
  });

  it("releases whatever is down when stopped partway, and plays nothing after", async () => {
    const stop = new AbortController();
    const playing = playKeyEdges([
      { at: 0, key: "right", down: true },
      { at: 0, key: "shift", down: true },
      { at: 60_000, key: "space", down: true },
    ], stop.signal);
    await vi.waitFor(() => expect(events).toHaveLength(2), { interval: 2 });
    stop.abort();
    await expect(playing).rejects.toThrow();
    expect(events.map((x) => x.e)).toEqual(["down 1", "down 3", "up 3", "up 1"]);
  });

  it("refuses an unknown key before pressing anything", async () => {
    await expect(playKeyEdges([{ at: 0, key: "right", down: true }, { at: 0, key: "nope", down: true }])).rejects.toThrow(/Unknown key/);
    expect(events).toEqual([]);
  });
});

describe("computer action:'sequence'", () => {
  it("plays the plan and says how long it ran", async () => {
    const r = await computerTool.execute({ action: "sequence", steps: [{ keys: ["right"], at_ms: 0, hold_ms: 20 }], _sessionId: "drive-1" });
    expect(r.content).toMatch(/^Played 1 step over 20 ms\./);
  });

  it("refuses a watched plan outside the desktop app, pressing nothing", async () => {
    const r = await computerTool.execute({ action: "sequence", steps: [{ keys: ["right"] }], until: "still", _sessionId: "drive-1" });
    expect(r).toMatchObject({ isError: true, content: expect.stringMatching(/desktop app/) });
    expect(events).toEqual([]);
  });

  it("refuses a bad plan without pressing anything", async () => {
    const r = await computerTool.execute({ action: "sequence", steps: [{ keys: [] }], _sessionId: "drive-1" });
    expect(r.isError).toBe(true);
    expect(events).toEqual([]);
  });
});

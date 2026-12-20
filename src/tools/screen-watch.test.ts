/**
 * `until` on a computer action (screen-watch.ts): the call's watch is read
 * and refused as it should be, the action starts only once the watch is
 * armed, a fired watch stops it without an error, and with no desktop app
 * the call says so instead of running unwatched.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenWatchEventMessage, ScreenWatchStartMessage } from "../desktop-contract/ipc.js";

type Spec = Omit<ScreenWatchStartMessage, "type" | "id">;
const bridge = vi.hoisted(() => ({
  started: [] as Spec[],
  stopped: 0,
  available: true,
  emit: null as ((e: ScreenWatchEventMessage) => void) | null,
}));
vi.mock("../desktop-bridge.js", () => ({
  desktopBridgeAvailable: () => bridge.available,
  desktopWatchScreen: (spec: Spec, onEvent: (e: ScreenWatchEventMessage) => void) => {
    if (!bridge.available) return null;
    bridge.started.push(spec);
    bridge.emit = onEvent;
    return () => { bridge.stopped++; };
  },
}));
vi.mock("../screen-capture.js", () => ({
  listMonitors: () => [{ index: 0, name: "A", x: 0, y: 0, width: 1920, height: 1080, primary: true }],
}));
vi.mock("./computer-frame.js", async (orig) => ({
  ...(await orig<typeof import("./computer-frame.js")>()),
  frontWindow: async () => null,
}));

const { runWatched, watchedLine, watchSpecOf, WATCH_FIRED } = await import("./screen-watch.js");

const event = (state: ScreenWatchEventMessage["state"], extra: Partial<ScreenWatchEventMessage> = {}) =>
  bridge.emit!({ type: "lax:screen-watch-event", id: 1, state, ...extra });

/** The watch has been asked for (after the monitor lookup). */
async function watchStarted(): Promise<void> {
  for (let i = 0; i < 100 && !bridge.emit; i++) await new Promise((r) => setTimeout(r, 1));
}

beforeEach(() => { bridge.started.length = 0; bridge.stopped = 0; bridge.available = true; bridge.emit = null; });

describe("watchSpecOf", () => {
  it("is none without until", () => {
    expect(watchSpecOf({ x: 1 })).toBeNull();
  });

  it("reads an area from its two corners, in either order", () => {
    expect(watchSpecOf({ until: "changes", x: 900, y: 600, to_x: 800, to_y: 500 })).toEqual({
      until: "changes", area: { x: 800, y: 500, width: 100, height: 100 },
    });
  });

  it("refuses what it cannot watch, saying why", () => {
    expect(watchSpecOf({ until: "soon" })).toMatch(/changes|still/);
    expect(watchSpecOf({ until: "changes" })).toMatch(/area/);
    expect(watchSpecOf({ until: "changes", x: 1, y: 1, to_x: 50 })).toMatch(/all four/);
    expect(watchSpecOf({ until: "still", still_ms: 10 })).toMatch(/still_ms/);
  });

  it('takes until "none", the default models fill in, as no watch', () => {
    expect(watchSpecOf({ until: "none", still_ms: 300, x: 0, y: 0, to_x: 0, to_y: 0 })).toBeNull();
  });

  it("takes corners left at zero, as models fill them, for no area", () => {
    expect(watchSpecOf({ until: "still", x: 0, y: 0, to_x: 0, to_y: 0, still_ms: 0 })).toEqual({ until: "still" });
    expect(watchSpecOf({ until: "changes", x: 0, y: 0, to_x: 0, to_y: 0 })).toMatch(/area/);
  });

  it("watches the whole screen for stillness", () => {
    expect(watchSpecOf({ until: "still", still_ms: 400 })).toEqual({ until: "still", stillMs: 400 });
  });
});

describe("runWatched", () => {
  it("starts the action only once the watch is armed, and stops it when the watch fires", async () => {
    let started = false;
    let stoppedBy: unknown;
    const run = runWatched({ until: "still" }, "s1", undefined, (signal) => new Promise<void>((_, reject) => {
      started = true;
      signal.addEventListener("abort", () => { stoppedBy = signal.reason; reject(new Error("aborted")); });
    }));
    await watchStarted();
    expect(bridge.started[0]).toMatchObject({ until: "still", bounds: { x: 0, y: 0, width: 1920, height: 1080 } });
    expect(started).toBe(false);
    event("armed");
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toBe(true);
    event("fired", { atMs: 640 });
    expect(await run).toEqual({ firedAtMs: 640 });
    expect(stoppedBy).toBe(WATCH_FIRED);
    expect(bridge.stopped).toBe(1);
  });

  it("lets the action run out when nothing happens", async () => {
    const run = runWatched({ until: "changes", area: { x: 10, y: 10, width: 50, height: 50 } }, "s1", undefined, async () => {});
    await watchStarted();
    event("armed");
    expect(await run).toEqual({});
    expect(bridge.stopped).toBe(1);
  });

  it("passes on a stop from the caller, even when the watch fired too", async () => {
    const caller = new AbortController();
    const run = runWatched({ until: "still" }, "s1", caller.signal, (signal) => new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("stopped by the user")));
    }));
    await watchStarted();
    event("armed");
    await new Promise((r) => setTimeout(r, 0));
    caller.abort();
    await expect(run).rejects.toThrow(/user/);
  });

  it("says why when the watch cannot start, and runs nothing", async () => {
    let ran = false;
    const run = runWatched({ until: "still" }, "s1", undefined, async () => { ran = true; });
    await watchStarted();
    event("failed", { error: "the screen stream did not start" });
    expect(await run).toMatch(/Could not watch the screen: the screen stream did not start/);
    expect(ran).toBe(false);
  });

  it("refuses without the desktop app", async () => {
    bridge.available = false;
    expect(await runWatched({ until: "still" }, "s1", undefined, async () => {})).toMatch(/desktop app/);
  });
});

describe("watchedLine", () => {
  it("says what stopped it, or that nothing did", () => {
    expect(watchedLine({ until: "still" }, { firedAtMs: 500 })).toBe("Stopped 500 ms in: the screen held still.");
    expect(watchedLine({ until: "changes" }, {})).toBe("The watched area did not change.");
  });
});

// Regression guard for the remote-control coordinate bug: a phone tap landed
// down-and-right of the target because the desktop mapped it onto a bogus
// 1920x1080 before injecting into nut.js's REAL (smaller) point space. On macOS
// the rect comes from nut.js getScreenSize(), the exact space injection uses; on
// Windows and Linux from listMonitors(), which the capture is cut from too. The
// reported size must be the real screen, and a normalized tap must land at the
// matching desktop point (no drift).

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// enableRemoteControl defaults to false (kill-switch); arm it so the pump injects.
vi.mock("../config.js", () => ({
  getRuntimeConfig: () => ({ enableRemoteControl: true }),
}));

// Stand in for the native nut.js driver. getScreenSize returns a screen whose
// size/aspect differ from the old 1920x1080 fallback, so a regression to the
// fallback would change the asserted numbers.
vi.mock("../tools/input-driver.js", () => ({
  getScreenSize: vi.fn(async () => ({ width: 1408, height: 881 })),
  setMousePosition: vi.fn(async () => {}),
  getMousePosition: vi.fn(async () => ({ x: 0, y: 0 })),
  clickMouse: vi.fn(async () => {}),
  pressButton: vi.fn(async () => {}),
  releaseButton: vi.fn(async () => {}),
  scroll: vi.fn(async () => {}),
  typeOnDesktop: vi.fn(async () => {}),
  pressKeys: vi.fn(async () => {}),
}));

const monitors = vi.hoisted(() => ({ list: [] as Array<{ index: number; name: string; x: number; y: number; width: number; height: number; primary: boolean }> }));
vi.mock("../screen-capture.js", () => ({ listMonitors: () => monitors.list }));

import { describeDisplays, ScreenInputController } from "./screen-input.js";
import { setMousePosition, getScreenSize } from "../tools/input-driver.js";

const platform = process.platform;
const pretend = (value: NodeJS.Platform) => Object.defineProperty(process, "platform", { value });
afterEach(() => pretend(platform));

describe("macOS: screen-input maps onto the real injection-space screen size", () => {
  beforeEach(() => {
    vi.mocked(setMousePosition).mockClear();
    vi.mocked(getScreenSize).mockClear();
    pretend("darwin");
  });

  it("describeDisplays reports the nut.js screen size, not the 1920x1080 fallback", async () => {
    const d = await describeDisplays();
    expect(d).toEqual({ count: 1, active: 0, width: 1408, height: 881 });
  });

  it("a centre tap lands at the screen centre (no down-right drift)", async () => {
    const c = new ScreenInputController(undefined, () => {});
    c.enqueue({ kind: "move", x: 0.5, y: 0.5 });
    await vi.waitFor(() => expect(setMousePosition).toHaveBeenCalled());
    expect(vi.mocked(setMousePosition).mock.calls[0]).toEqual([704, 440.5]);
  });

  it("the far corner maps to the far corner, not past it", async () => {
    const c = new ScreenInputController(undefined, () => {});
    c.enqueue({ kind: "move", x: 1, y: 1 });
    await vi.waitFor(() => expect(setMousePosition).toHaveBeenCalled());
    expect(vi.mocked(setMousePosition).mock.calls[0]).toEqual([1408, 881]);
  });

  it("re-resolves the rect after a monitor switch", async () => {
    const c = new ScreenInputController(undefined, () => {});
    c.enqueue({ kind: "move", x: 0.5, y: 0.5 });
    await vi.waitFor(() => expect(setMousePosition).toHaveBeenCalled());
    expect(getScreenSize).toHaveBeenCalledTimes(1); // resolved + cached

    c.setMonitor(1); // invalidates the cached rect
    c.enqueue({ kind: "move", x: 0.5, y: 0.5 });
    await vi.waitFor(() => expect(vi.mocked(setMousePosition).mock.calls.length).toBe(2));
    expect(getScreenSize).toHaveBeenCalledTimes(2); // re-resolved, not stale
  });
});

describe.each(["win32", "linux"] as const)("%s: the size comes from the monitor list the capture uses", (os) => {
  beforeEach(() => {
    vi.mocked(getScreenSize).mockClear();
    pretend(os);
    monitors.list = [{ index: 0, name: "screen", x: 0, y: 0, width: 1280, height: 900, primary: true }];
  });

  it("reports it, without loading the input library, which can end the server on Linux", async () => {
    expect(await describeDisplays()).toEqual({ count: 1, active: 0, width: 1280, height: 900 });
    expect(getScreenSize).not.toHaveBeenCalled();
  });
});

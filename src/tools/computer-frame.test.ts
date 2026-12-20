import { afterEach, describe, expect, it } from "vitest";
import { clearFrame, frameLine, frameOf, frameToDesktop, frontWindowLine, lastFrame, lookMonitor, lookScale, monitorAt, recordFrame } from "./computer-frame.js";

const primary = { index: 0, name: "A", x: 0, y: 0, width: 1920, height: 1080, primary: true };
const second = { index: 1, name: "B", x: 1920, y: 0, width: 1920, height: 1080, primary: false };
const left = { index: 2, name: "C", x: -2560, y: -360, width: 2560, height: 1440, primary: false };

afterEach(() => clearFrame("s1"));

describe("frameToDesktop", () => {
  it("scales a half-size capture back to the monitor's pixels", () => {
    // The bug this fixes: a target at (400, 300) in screen_capture's default
    // half-size image of a 1920x1080 primary is at (800, 600) on the desktop.
    expect(frameToDesktop(frameOf(primary, { width: 960, height: 540 }), 400, 300)).toEqual({ x: 800, y: 600 });
  });

  it("adds a second monitor's offset", () => {
    expect(frameToDesktop(frameOf(second, { width: 1280, height: 720 }), 640, 360)).toEqual({ x: 2880, y: 540 });
  });

  it("handles a monitor left of and above the primary (negative origin)", () => {
    expect(frameToDesktop(frameOf(left, { width: 1280, height: 720 }), 0, 0)).toEqual({ x: -2560, y: -360 });
    expect(frameToDesktop(frameOf(left, { width: 1280, height: 720 }), 1280, 720)).toEqual({ x: 0, y: 1080 });
  });

  it("is the identity on a full-size capture of the primary", () => {
    expect(frameToDesktop(frameOf(primary, { width: 1920, height: 1080 }), 123, 456)).toEqual({ x: 123, y: 456 });
  });
});

describe("the session's frame", () => {
  it("is the last one recorded, per session", () => {
    expect(lastFrame("s1")).toBeUndefined();
    recordFrame("s1", frameOf(primary, { width: 960, height: 540 }));
    recordFrame("s1", frameOf(second, { width: 1280, height: 720 }));
    expect(lastFrame("s1")?.monitorIndex).toBe(1);
    expect(lastFrame("s2")).toBeUndefined();
  });
});

describe("monitorAt", () => {
  it("finds the monitor holding a point, else the primary", () => {
    expect(monitorAt([primary, second, left], 2000, 10)?.index).toBe(1);
    expect(monitorAt([primary, second, left], -100, 0)?.index).toBe(2);
    expect(monitorAt([primary, second, left], undefined, undefined)?.index).toBe(0);
    expect(monitorAt([primary, second], 99_999, 0)?.index).toBe(0);
  });
});

describe("frameLine", () => {
  it("tells the model the image size, the monitor and how to click what it sees", () => {
    const line = frameLine(frameOf(second, { width: 1280, height: 720 }));
    expect(line).toContain("1280x720");
    expect(line).toContain("monitor index 1");
    expect(line).toContain('space:"screenshot"');
  });
});

describe("lookMonitor", () => {
  const monitors = [primary, second];
  const onSecond = { title: "Home - File Explorer", x: 2100, y: 100, width: 1200, height: 800 };
  const lastOnPrimary = frameOf(primary, { width: 1280, height: 720 });

  it("follows the focused window, over the screen the session last looked at", () => {
    // win+e has no point: Explorer opened on the second monitor while the look
    // kept showing the first, and the model opened it again and again.
    expect(lookMonitor(monitors, onSecond, {}, lastOnPrimary)?.index).toBe(1);
  });

  it("without a focused window, takes the action's point, then the last frame, then the primary", () => {
    expect(lookMonitor(monitors, null, { x: 2500, y: 500 }, lastOnPrimary)?.index).toBe(1);
    expect(lookMonitor(monitors, null, {}, frameOf(second, { width: 1280, height: 720 }))?.index).toBe(1);
    expect(lookMonitor(monitors, null, {}, undefined)?.index).toBe(0);
  });

  it("takes the monitor Windows names over the window's rectangle", () => {
    // Chrome maximized on the second monitor came back from the input
    // library as left 1912, width 8: its centre on the first (2026-12-18).
    const clipped = { title: "YouTube - Google Chrome", x: 1912, y: 0, width: 8, height: 1040, monitorName: second.name };
    expect(lookMonitor(monitors, clipped, {}, lastOnPrimary)?.index).toBe(1);
    expect(frontWindowLine(clipped, monitors)).toBe('Focused window: "YouTube - Google Chrome" on monitor index 1.');
    // A name no monitor has falls back to the rectangle.
    expect(lookMonitor(monitors, { ...clipped, monitorName: "\\\\.\\DISPLAY9" }, {}, lastOnPrimary)?.index).toBe(0);
  });

  it("ignores a window off every screen (a minimised one sits at -32000)", () => {
    const minimised = { title: "x", x: -32000, y: -32000, width: 160, height: 28 };
    expect(lookMonitor(monitors, minimised, { x: 2500, y: 500 }, undefined)?.index).toBe(1);
  });
});

describe("frontWindowLine", () => {
  it("names the focused window and its monitor", () => {
    expect(frontWindowLine({ title: "Home - File Explorer", x: 2100, y: 100, width: 1200, height: 800 }, [primary, second]))
      .toBe('Focused window: "Home - File Explorer" on monitor index 1.');
  });

  it("names no monitor for a window whose rectangle the OS would not give", () => {
    expect(frontWindowLine({ title: "Notepad", x: 0, y: 0, width: 0, height: 0 }, [primary])).toBe('Focused window: "Notepad".');
  });

  it("says nothing when the window query is unavailable", () => {
    expect(frontWindowLine(null, [primary])).toBe("");
  });
});

describe("lookScale", () => {
  it("brings a Retina Mac's look to 1280 pixels, not 2560", () => {
    const scale = lookScale(1408, { pixelRatio: 2 });
    expect(Math.round(1408 * 2 * scale)).toBe(1280);
  });

  it("scales a Windows monitor, already in pixels, as before, and never enlarges", () => {
    expect(lookScale(2560, {})).toBe(0.5);
    expect(lookScale(600, {})).toBe(1);
    expect(lookScale(500, { pixelRatio: 2 })).toBe(1);
  });
});

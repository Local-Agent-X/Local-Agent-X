import { afterEach, describe, expect, it } from "vitest";
import { clearFrame, frameLine, frameOf, frameToDesktop, lastFrame, monitorAt, recordFrame } from "./computer-frame.js";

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

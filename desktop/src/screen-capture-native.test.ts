import { describe, expect, it, vi } from "vitest";
import { displayAt } from "./screen-capture-native";

// Hoisted above the import by vitest: the module only needs the names.
vi.mock("electron", () => ({ desktopCapturer: {}, screen: {} }));

const display = (id: number, x: number, scale = 1) =>
  ({ id, bounds: { x, y: 0, width: 1920 / scale, height: 1080 / scale }, scaleFactor: scale }) as unknown as Electron.Display;

describe("displayAt: the display a server rectangle names", () => {
  const first = display(1, 0);
  const second = display(2, 1920);

  it("is the display at exactly that rectangle, whatever order Electron lists them in", () => {
    expect(displayAt([second, first], { x: 1920, y: 0, width: 1920, height: 1080 })).toBe(second);
    expect(displayAt([second, first], { x: 0, y: 0, width: 1920, height: 1080 })).toBe(first);
  });

  it("matches a scaled display by its rectangle in screen pixels", () => {
    const scaled = display(3, 1920, 1.5);
    const toScreen = (r: { x: number; y: number; width: number; height: number }) =>
      r.x === 1920 ? { x: 1920, y: 0, width: r.width * 1.5, height: r.height * 1.5 } : r;
    expect(displayAt([first, scaled], { x: 1920, y: 0, width: 1920, height: 1080 }, toScreen)).toBe(scaled);
  });

  it("is none for a rectangle no display has, so the server captures it itself", () => {
    expect(displayAt([first, second], { x: 3840, y: 0, width: 1920, height: 1080 }, (r) => r)).toBeUndefined();
  });
});

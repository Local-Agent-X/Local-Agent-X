/**
 * What a click, drag or scroll asked for is what the input driver receives:
 * the button, the count, the points and the direction. The result text says
 * "right-clicked" from the request, so only the driver's side shows a right
 * click that went out as a left one.
 *
 * Nothing here can reach the real mouse or keyboard. The driver is replaced
 * whole (the original is never loaded), and the modules under and beside it
 * are empty: using anything from them throws.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { calls, record } = vi.hoisted(() => {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  /** A stand-in that notes what it was given, without the trailing signal. */
  const record = (fn: string, given: number) => async (...args: unknown[]) => { calls.push({ fn, args: args.slice(0, given) }); };
  return { calls, record };
});

vi.mock("./input-driver.js", () => ({
  moveMouse: record("move", 2),
  setMousePosition: record("setPosition", 2),
  clickMouse: record("click", 1),
  dragMouse: record("drag", 3),
  pressButton: record("pressButton", 1),
  releaseButton: record("releaseButton", 1),
  scroll: record("scroll", 2),
  typeText: record("type", 1),
  pressKeys: record("press", 1),
  playKeyEdges: record("playKeyEdges", 1),
  getMousePosition: async () => ({ x: 0, y: 0 }),
  inputPlatformSupported: () => false,
  InputAbortError: class extends Error {},
  InputPermissionError: class extends Error {},
  InputUnsupportedError: class extends Error {},
  USER_SPOKE: "user-spoke",
}));
vi.mock("@nut-tree-fork/nut-js", () => ({}));
vi.mock("../screen-capture.js", () => ({}));
vi.mock("./ui-automation.js", () => ({}));
vi.mock("./desktop-windows.js", () => ({}));
vi.mock("./computer-control-glow.js", () => ({ withControlGlow: (f: () => Promise<unknown>) => f() }));
vi.mock("./computer-frame.js", async (orig) => ({
  ...(await orig<typeof import("./computer-frame.js")>()),
  frontWindow: async () => null,
  captureLook: async () => { throw new Error("no screenshot in this test"); },
}));

const { computerTool } = await import("./input-tools.js");

const computer = (args: Record<string, unknown>) => computerTool.execute({ _sessionId: "chat-click", ...args });

/** The one click the driver received. */
function clicked(): unknown {
  expect(calls.map((c) => c.fn)).toEqual(["click"]);
  return calls[0].args[0];
}

beforeEach(() => { calls.length = 0; });

describe("computer click: what the driver receives", () => {
  it.each(["right", "middle", "left"])("a %s click is made with that button, where asked, once", async (button) => {
    const r = await computer({ action: "click", x: 10, y: 20, button });
    expect(clicked()).toMatchObject({ x: 10, y: 20, button, double: false });
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(new RegExp(`^${button}-clicked at \\(10, 20\\)`));
  });

  it("is a left click when no button is named", async () => {
    await computer({ action: "click", x: 10, y: 20 });
    expect(clicked()).toMatchObject({ button: "left", double: false });
  });

  it("reads the button's name in any case", async () => {
    await computer({ action: "click", x: 10, y: 20, button: "RIGHT" });
    expect(clicked()).toMatchObject({ button: "right" });
  });

  it("is a double click only when asked for", async () => {
    const r = await computer({ action: "click", x: 10, y: 20, button: "right", double: true });
    expect(clicked()).toMatchObject({ x: 10, y: 20, button: "right", double: true });
    expect(r.content).toMatch(/^double-right-clicked/i);

    calls.length = 0;
    await computer({ action: "click", x: 10, y: 20, double: false });
    expect(clicked()).toMatchObject({ double: false });
  });

  it("takes each coordinate as its own number, numeric strings and a monitor left of the primary included", async () => {
    await computer({ action: "click", x: "-1200", y: "45" });
    expect(clicked()).toMatchObject({ x: -1200, y: 45 });
  });

  it("with no coordinates, clicks where the cursor is", async () => {
    const r = await computer({ action: "click", button: "right" });
    expect(clicked()).toMatchObject({ x: undefined, y: undefined, button: "right" });
    expect(r.content).toMatch(/^right-clicked\./);
  });
});

describe("computer drag: what the driver receives", () => {
  it("the start, then the end, and the button held", async () => {
    const r = await computer({ action: "drag", from_x: 1, from_y: 2, to_x: 30, to_y: 40, button: "right" });
    expect(calls).toEqual([{ fn: "drag", args: [{ x: 1, y: 2 }, { x: 30, y: 40 }, "right"] }]);
    expect(r.content).toMatch(/from \(1, 2\) to \(30, 40\)/);
  });

  it("holds the left button when none is named", async () => {
    await computer({ action: "drag", from_x: 1, from_y: 2, to_x: 30, to_y: 40 });
    expect(calls).toEqual([{ fn: "drag", args: [{ x: 1, y: 2 }, { x: 30, y: 40 }, "left"] }]);
  });
});

describe("computer scroll: what the driver receives", () => {
  it.each([
    ["down", 0, 3],
    ["up", 0, -4],
    ["right", 5, 0],
    ["left", -6, 0],
  ])("%s, by the ticks asked", async (way, dx, dy) => {
    const r = await computer({ action: "scroll", dx, dy });
    expect(calls).toEqual([{ fn: "scroll", args: [dx, dy] }]);
    expect(r.content).toContain(`${Math.abs(dx || dy)} ${way}`);
  });

  it("moves over the point first when given one", async () => {
    await computer({ action: "scroll", dy: 2, x: 10, y: 20 });
    expect(calls).toEqual([{ fn: "move", args: [10, 20] }, { fn: "scroll", args: [0, 2] }]);
  });
});

import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { applyOwnerInput, parseOwnerInput, type OwnerInput } from "./owner-input.js";

describe("parseOwnerInput", () => {
  it("reads the panel's messages", () => {
    expect(parseOwnerInput({ t: "mouse", kind: "down", x: 0.5, y: 1, button: "right", clicks: 2 })).toEqual({ t: "mouse", kind: "down", x: 0.5, y: 1, button: "right", clicks: 2 });
    expect(parseOwnerInput({ t: "key", key: "Control+Shift+ArrowLeft" })).toEqual({ t: "key", key: "Control+Shift+ArrowLeft" });
    expect(parseOwnerInput({ t: "key", key: "Control++" })).toEqual({ t: "key", key: "Control++" });
    expect(parseOwnerInput({ t: "text", text: "é漢" })).toEqual({ t: "text", text: "é漢" });
    expect(parseOwnerInput({ t: "wheel", x: 0, y: 0, dx: "a", dy: 1e9 })).toMatchObject({ dx: 0, dy: 5000 });
  });
  it.each([
    { t: "mouse", kind: "down", x: 1.2, y: 0 }, { t: "mouse", kind: "drag", x: 0, y: 0 }, { t: "mouse", kind: "down", x: NaN, y: 0 },
    { t: "key", key: "Hyper" }, { t: "key", key: "é" }, { t: "key", key: "Control+" }, { t: "text", text: "" }, { t: "text", text: "x".repeat(20_001) }, { t: "go", url: "x" },
  ])("refuses %j", (message) => { expect(parseOwnerInput(message)).toBeNull(); });
});

describe("applyOwnerInput", () => {
  const run = async (input: OwnerInput) => {
    const calls: unknown[][] = [];
    const record = (name: string) => vi.fn(async (...args: unknown[]) => { calls.push([name, ...args]); });
    const page = {
      mouse: { move: record("move"), down: record("down"), up: record("up"), wheel: record("wheel") },
      keyboard: { press: record("press"), type: record("type"), insertText: record("insert") },
    } as unknown as Page;
    await applyOwnerInput(page, { width: 1000, height: 500 }, input);
    return calls;
  };
  it("a point is a share of the page's visible area", async () => {
    expect(await run({ t: "mouse", kind: "down", x: 0.5, y: 0.5, button: "left", clicks: 1 }))
      .toEqual([["move", 500, 250], ["down", { button: "left", clickCount: 1 }]]);
  });
  it("one character is a key press, a paste is inserted", async () => {
    expect(await run({ t: "text", text: "é" })).toEqual([["type", "é"]]);
    expect(await run({ t: "text", text: "pasted" })).toEqual([["insert", "pasted"]]);
  });
});

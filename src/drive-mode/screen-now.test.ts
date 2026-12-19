import { beforeEach, describe, expect, it, vi } from "vitest";

const screen = vi.hoisted(() => ({
  title: "Report - Word" as string | null,
  selection: "teh quick brown fox" as string | null,
  slow: false,
}));
vi.mock("../tools/computer-frame.js", () => ({
  frontWindow: vi.fn(async () => (screen.title ? { title: screen.title, x: 0, y: 0, width: 10, height: 10 } : null)),
}));
vi.mock("../tools/ui-automation.js", () => ({
  readSelection: vi.fn(() => (screen.slow ? new Promise(() => { /* never answers */ }) : Promise.resolve(screen.selection))),
}));

import { screenNowSection, screenNowText, SELECTION_MAX_CHARS } from "./screen-now.js";
import { noteMessageSurface, resetTurnSurfaces, startTurnSurface } from "./turn-surface.js";

beforeEach(() => {
  screen.title = "Report - Word";
  screen.selection = "teh quick brown fox";
  screen.slow = false;
  resetTurnSurfaces();
});

describe("screenNowText", () => {
  it("names the front window and quotes the selection, as external content", () => {
    const text = screenNowText("Report - Word", "teh quick");
    expect(text).toContain('Front window: "Report - Word"');
    expect(text).toContain("Selected text in it:\nteh quick");
    expect(text).toMatch(/EXTERNAL|external/);
  });

  it("cuts a long selection", () => {
    const text = screenNowText(null, "x".repeat(SELECTION_MAX_CHARS + 50));
    expect(text).toContain(`${"x".repeat(SELECTION_MAX_CHARS)}…`);
    expect(text).not.toContain("x".repeat(SELECTION_MAX_CHARS + 1));
  });

  it("says nothing when there is nothing to say", () => {
    expect(screenNowText(null, "   ")).toBe("");
    expect(screenNowText(null, null)).toBe("");
  });
});

describe("screenNowSection", () => {
  it("is empty for any chat but a drive turn", async () => {
    expect(await screenNowSection("chat-1")).toBe("");
    noteMessageSurface("drive-9", undefined);
    startTurnSurface("drive-9");
    expect(await screenNowSection("drive-9")).toBe(""); // typed in Agent X's window: an ordinary turn
  });

  it("reads the window and the selection for a drive turn", async () => {
    const text = await screenNowSection("drive-1");
    expect(text).toContain("Report - Word");
    expect(text).toContain("teh quick brown fox");
  });

  it("leaves out a read that does not answer in time, without failing the turn", async () => {
    screen.slow = true;
    const text = await screenNowSection("drive-1");
    expect(text).toContain("Report - Word");
    expect(text).not.toContain("Selected text");
  }, 5000);
});

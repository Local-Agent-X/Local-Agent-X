import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../types.js";
import type { UiControl, UiWindowRead } from "./ui-automation.js";

const reads = vi.hoisted(() => ({ next: null as UiWindowRead | null, ids: [] as Array<string | undefined>, readable: true }));
vi.mock("./ui-automation.js", () => ({
  readControls: vi.fn(async (id?: string) => { reads.ids.push(id); return reads.next; }),
  readsControls: () => reads.readable,
}));
vi.mock("./desktop-windows.js", () => ({
  openWindows: async () => [
    { id: "11", title: "Untitled - Notepad", minimized: false, handle: null },
    { id: "22", title: "Calculator", minimized: false, handle: null },
  ],
}));

import { aimed, centre, controlNamed, controlsText, controlsTool, LISTED_CONTROLS_MAX } from "./computer-controls.js";

function ctl(type: string, name: string, x: number, y: number, extra: Partial<UiControl> = {}): UiControl {
  return { type, name, x, y, width: 20, height: 10, focused: false, enabled: true, ...extra };
}

const calc: UiWindowRead = {
  title: "Calculator",
  truncated: false,
  controls: [
    ctl("text", "Calculator", 0, 0),
    ctl("button", "Equals", 100, 200),
    ctl("button", "Plus", 100, 180),
    ctl("text", "Display is 0", 0, 40),
    ctl("edit", "Search", 300, 10, { value: "kittens", focused: true }),
    ctl("button", "Memory recall", 0, 300, { enabled: false }),
  ],
};

beforeEach(() => { reads.next = calc; reads.ids = []; });

describe("controlsText", () => {
  it("names the window and gives each control its centre, value and marks", () => {
    const text = controlsText(calc);
    expect(text).toContain('Controls in "Calculator"');
    expect(text).toContain('button "Equals" at (110, 205)');
    expect(text).toContain('edit "Search" = "kittens" at (310, 15) [focused]');
    expect(text).toContain('button "Memory recall" at (10, 305) [disabled]');
  });

  it("drops plain text that only repeats a control beside it", () => {
    const read: UiWindowRead = { title: "Page", truncated: false, controls: [ctl("text", "ROOM", 100, 98), ctl("link", "ROOM", 100, 100)] };
    expect(controlsText(read).match(/ROOM/g)).toHaveLength(1);
    expect(controlsText(read)).toContain('link "ROOM"');
  });

  it("caps the list and says there is more", () => {
    const many = Array.from({ length: LISTED_CONTROLS_MAX + 5 }, (_, i) => ctl("button", `b${i}`, i, 0));
    const text = controlsText({ title: "Big", truncated: false, controls: many });
    expect(text.split("\n").filter((l) => l.startsWith("button"))).toHaveLength(LISTED_CONTROLS_MAX);
    expect(text).toContain("more below");
  });

  it("sends a window that lists nothing to a screenshot", () => {
    expect(controlsText({ title: "Game", truncated: false, controls: [] })).toMatch(/take a screenshot/);
  });
});

describe("controlNamed", () => {
  it("prefers the exact name to one holding it", () => {
    const controls = [ctl("button", "Equals sign help", 0, 0), ctl("button", "Equals", 50, 50)];
    expect(controlNamed(controls, "equals")).toEqual({ control: controls[1] });
  });

  it("prefers a control a person acts on to text of the same name", () => {
    const controls = [ctl("text", "Sign in", 0, 0), ctl("button", "Sign in", 0, 100)];
    expect(controlNamed(controls, "Sign in")).toEqual({ control: controls[1] });
  });

  it("matches a field by what is typed in it", () => {
    expect(controlNamed(calc.controls, "kittens")).toEqual({ control: calc.controls[4] });
  });

  it("asks when one name fits controls in different places", () => {
    const controls = [ctl("button", "Close", 0, 0), ctl("button", "Close", 400, 300)];
    const match = controlNamed(controls, "close");
    expect("candidates" in match && match.candidates).toHaveLength(2);
  });

  it("says none for a name nothing has, or an empty one", () => {
    expect(controlNamed(calc.controls, "Divide")).toEqual({ none: true });
    expect(controlNamed(calc.controls, "  ")).toEqual({ none: true });
  });
});

function recorder() {
  const calls: Record<string, unknown>[] = [];
  const tool: ToolDefinition = {
    name: "computer_click", description: "", parameters: { type: "object", properties: {} },
    async execute(args) { calls.push(args); return { content: "Clicked." }; },
  };
  return { calls, tool: aimed(tool) };
}

describe("aimed", () => {
  it("clicks the named control's centre, in desktop pixels", async () => {
    const { calls, tool } = recorder();
    const result = await tool.execute({ control: "Equals", space: "screenshot" });
    expect(calls).toEqual([{ x: 110, y: 205 }]);
    expect(result.content).toBe('Clicked. (button "Equals")');
  });

  it("passes a call with no control through untouched", async () => {
    const { calls, tool } = recorder();
    await tool.execute({ x: 1, y: 2 });
    expect(calls).toEqual([{ x: 1, y: 2 }]);
    expect(reads.ids).toEqual([]);
  });

  it("lists the window's controls when the name is not there, and clicks nothing", async () => {
    const { calls, tool } = recorder();
    const result = await tool.execute({ control: "Divide" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain('No control in "Calculator" is called "Divide"');
    expect(result.content).toContain('button "Equals"');
    expect(calls).toEqual([]);
  });

  it("names the candidates when the name is ambiguous, and clicks nothing", async () => {
    reads.next = { title: "Two", truncated: false, controls: [ctl("button", "OK", 0, 0), ctl("button", "OK", 500, 500)] };
    const { calls, tool } = recorder();
    const result = await tool.execute({ control: "OK" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("fits more than one control");
    expect(result.content).toContain("(510, 505)");
    expect(calls).toEqual([]);
  });

  it("says so when the window cannot be read", async () => {
    reads.next = null;
    const { calls, tool } = recorder();
    expect((await tool.execute({ control: "Equals" })).content).toMatch(/could not be read/);
    expect(calls).toEqual([]);
  });
});

describe("controls action", () => {
  it("reads the front window by default, wrapped as external content", async () => {
    const result = await controlsTool.execute({});
    expect(reads.ids).toEqual([undefined]);
    expect(String(result.content)).toContain('button "Equals"');
    expect(String(result.content)).not.toBe(controlsText(calc));
  });

  it("reads the window a word of its title names", async () => {
    await controlsTool.execute({ name: "notepad" });
    expect(reads.ids).toEqual(["11"]);
  });

  it("says no window matches rather than reading another", async () => {
    const result = await controlsTool.execute({ name: "Excel" });
    expect(result.isError).toBe(true);
    expect(reads.ids).toEqual([]);
  });
});

describe("where no reader runs (Linux)", () => {
  it("the controls action is blocked, not failed", async () => {
    reads.readable = false;
    try {
      expect((await controlsTool.execute({})).status).toBe("blocked");
    } finally { reads.readable = true; }
  });
});

it("a control's centre rounds to whole pixels", () => {
  expect(centre(ctl("button", "x", 0, 0, { width: 5, height: 5 }))).toEqual({ x: 3, y: 3 });
});

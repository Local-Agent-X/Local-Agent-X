/**
 * The model's clicks and keys never land on Agent X's own windows
 * (own-windows.ts), asked at the press, in the driver every `computer` action
 * goes through. The OS's answer is stood in for; no real mouse or keyboard is
 * reached.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const APP = 4242, OTHER = 77;
const NOTEPAD = { pid: OTHER, program: "C:\\Windows\\notepad.exe" };
const AGENT_X = { pid: APP, program: "C:\\Programs\\Local Agent X\\Local Agent X.exe" };
const BROWSER = { pid: 88, program: "D:\\Anything\\browser.exe" };
const POPUP = { pid: 9, program: "C:\\Windows\\SystemApps\\ShellExperienceHost_cw5n1h2txyewy\\ShellExperienceHost.exe" };

const os = vi.hoisted(() => ({
  sent: [] as string[],
  /** Whose window is at a point, and whose has the keyboard. */
  at: (_x: number, _y: number): { pid: number; program: string } | null => null,
  focus: (): { pid: number; program: string } | null => null,
  pointer: { x: 0, y: 0 },
  waiting: 0,
  noRecord: false,
}));
vi.mock("@nut-tree-fork/nut-js", () => ({
  Key: new Proxy({}, { get: (_t, name) => name }),
  Button: { LEFT: "left", RIGHT: "right", MIDDLE: "middle" },
  Point: class { constructor(public x: number, public y: number) {} },
  straightTo: (p: unknown) => p,
  mouse: {
    config: {},
    getPosition: async () => os.pointer,
    setPosition: async (p: { x: number; y: number }) => { os.pointer = p; },
    move: async (p: { x: number; y: number }) => { os.pointer = p; },
    click: async () => { os.sent.push("click"); },
    doubleClick: async () => { os.sent.push("double"); },
    pressButton: async () => { os.sent.push("button down"); },
    releaseButton: async () => { os.sent.push("button up"); },
    scrollDown: async () => { os.sent.push("scroll"); },
  },
  keyboard: {
    config: {},
    type: async (text: string) => { os.sent.push(`type ${text}`); },
    pressKey: async (k: string) => { os.sent.push(`down ${k}`); },
    releaseKey: async (k: string) => { os.sent.push(`up ${k}`); },
  },
}));
vi.mock("./window-process-win.js", () => ({ processAtPoint: (x: number, y: number) => os.at(x, y), focusedProcess: () => os.focus() }));
vi.mock("./registered-browsers-win.js", () => ({ isRegisteredBrowser: (program: string) => (os.noRecord || !program ? null : program === "D:\\Anything\\browser.exe") }));
vi.mock("../approval-manager.js", () => ({ getApprovalManager: () => ({ pendingCount: () => os.waiting }) }));
vi.mock("./computer-control-glow.js", () => ({ withControlGlow: (f: () => Promise<unknown>) => f() }));
vi.mock("./computer-frame.js", async (orig) => ({ ...(await orig<typeof import("./computer-frame.js")>()), frontWindow: async () => null }));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { value: "win32" });
const parentPid = process.env.LAX_PARENT_PID;
afterAll(() => {
  Object.defineProperty(process, "platform", platform);
  if (parentPid === undefined) delete process.env.LAX_PARENT_PID; else process.env.LAX_PARENT_PID = parentPid;
});

const { computerTool } = await import("./input-tools.js");
const driver = await import("./input-driver.js");
const { goesToTheSystem, isOwnWindow } = await import("./own-windows.js");
const computer = (args: Record<string, unknown>) => computerTool.execute({ _sessionId: "chat-own", ...args });

beforeEach(() => {
  process.env.LAX_PARENT_PID = String(APP);
  Object.assign(os, { sent: [], at: () => NOTEPAD, focus: () => NOTEPAD, pointer: { x: 0, y: 0 }, waiting: 0, noRecord: false });
});
afterEach(() => { vi.restoreAllMocks(); });

const CLICKS: Array<[string, Record<string, unknown>]> = [
  ["a click", { action: "click", x: 500, y: 500 }],
  ["a double right click", { action: "click", x: 500, y: 500, button: "right", double: true }],
  ["a drag from it", { action: "drag", from_x: 500, from_y: 500, to_x: 10, to_y: 10 }],
  ["a drag onto it", { action: "drag", from_x: 10, from_y: 10, to_x: 500, to_y: 500 }],
];
const KEYS: Array<[string, Record<string, unknown>]> = [
  ["Enter", { action: "press", keys: ["enter"] }],
  ["Space held", { action: "press", keys: ["space"], hold_ms: 20 }],
  ["Win+Enter, which the system does not take", { action: "press", keys: ["win", "enter"] }],
  ["typed text", { action: "type", text: "yes\n" }],
  ["a sequence", { action: "sequence", steps: [{ keys: ["tab"] }, { keys: ["enter"], at_ms: 60 }] }],
];

describe("a press on Agent X's own window", () => {
  it.each(CLICKS)("%s is refused, and no button goes down", async (_what, args) => {
    os.at = (x) => (x >= 400 ? AGENT_X : NOTEPAD);
    const r = await computer(args);
    expect(r).toMatchObject({ isError: true, status: "blocked" });
    expect(r.content).toMatch(/Local Agent X's own window/);
    expect(os.sent).toEqual([]);
  });

  it("a click where the pointer already is asks about that place", async () => {
    os.pointer = { x: 450, y: 9 };
    os.at = (x) => (x >= 400 ? AGENT_X : NOTEPAD);
    expect((await computer({ action: "click" })).status).toBe("blocked");
    expect(os.sent).toEqual([]);
  });

  it.each(KEYS)("%s is refused while it has the keyboard", async (_what, args) => {
    os.focus = () => AGENT_X;
    const r = await computer(args);
    expect(r).toMatchObject({ isError: true, status: "blocked" });
    expect(r.content).toMatch(/Local Agent X's own window has the keyboard/);
    expect(os.sent).toEqual([]);
  });

  it("text and sequences stop where the keyboard moves to it", async () => {
    os.focus = () => (os.sent.length < 2 ? NOTEPAD : AGENT_X);
    const typed = await computer({ action: "type", text: "ok yes" });
    expect(typed.status).toBe("blocked");
    expect(typed.content).toMatch(/The first 2 characters were typed/);
    expect(os.sent).toEqual(["type o", "type k"]);
    os.focus = () => (os.sent.length === 0 ? NOTEPAD : AGENT_X);
    os.sent = [];
    expect((await computer({ action: "sequence", steps: [{ keys: ["a"] }, { keys: ["enter"], at_ms: 60 }] })).status).toBe("blocked");
    expect(os.sent).toEqual(["down A", "up A"]);
  });
});

describe("an action that presses more than once asks before each press", () => {
  /** The window in front closes at the first press, and Agent X is under it. */
  const uncovered = (pressed: string) => () => (os.sent.includes(pressed) ? AGENT_X : NOTEPAD);

  it("a double-click whose first click closes what covered Agent X", async () => {
    os.at = uncovered("click");
    const r = await computer({ action: "click", x: 5, y: 5, double: true });
    expect(r.status).toBe("blocked");
    expect(r.content).toMatch(/The first click of the two was made/);
    expect(os.sent).toEqual(["click"]);
  });

  it("a chord whose earlier keys close it", async () => {
    os.focus = uncovered("down F4");
    expect((await computer({ action: "press", keys: ["alt", "f4", "enter"] })).status).toBe("blocked");
    expect(os.sent).toEqual(["down LeftAlt", "down F4", "up F4", "up LeftAlt"]);
  });

  it("an approval that comes up between the two clicks of a double-click in a browser", async () => {
    os.at = () => { os.waiting = os.sent.length; return BROWSER; };
    expect((await computer({ action: "click", x: 5, y: 5, double: true })).status).toBe("blocked");
    expect(os.sent).toEqual(["click"]);
  });

  it("both clicks of a double-click land as one, in any other app", async () => {
    const at: number[] = [];
    os.at = () => { at.push(performance.now()); return NOTEPAD; };
    await computer({ action: "click", x: 5, y: 5 });
    at.length = 0; os.sent = [];
    expect((await computer({ action: "click", x: 5, y: 5, double: true })).isError).toBeFalsy();
    expect(os.sent).toEqual(["click", "click"]);
    expect(at).toHaveLength(2);
    expect(at[1] - at[0]).toBeLessThan(200); // the shortest double-click time there is
  });

  it("waits before it asks, never between the answer and the press", async () => {
    const nut = (await import("@nut-tree-fork/nut-js")) as unknown as { mouse: { config: { autoDelayMs: number }; click: () => Promise<void> } };
    const pauses: number[] = [];
    vi.spyOn(nut.mouse, "click").mockImplementation(async () => { pauses.push(nut.mouse.config.autoDelayMs); });
    await computer({ action: "click", x: 5, y: 5, double: true });
    expect(pauses).toEqual([0, 0]);
    expect(nut.mouse.config.autoDelayMs).toBe(30);
  });
});

describe("a web browser, where Agent X can be open too", () => {
  beforeEach(() => { os.at = () => BROWSER; os.focus = () => BROWSER; });

  it.each([...CLICKS, ...KEYS])("%s: refused while an approval waits, and only then", async (_what, args) => {
    os.waiting = 1;
    const r = await computer(args);
    expect(r.status).toBe("blocked");
    expect(r.content).toMatch(/an approval is waiting.*a web browser's window/);
    expect(os.sent).toEqual([]);
    os.waiting = 0;
    expect((await computer(args)).isError).toBeFalsy();
  });

  it("any window counts as one while the record of browsers can't be read", async () => {
    os.at = () => NOTEPAD; os.noRecord = true; os.waiting = 1;
    expect((await computer({ action: "click", x: 5, y: 5 })).status).toBe("blocked");
  });
});

describe("what goes on as before", () => {
  it.each([...CLICKS, ...KEYS])("%s in another app", async (_what, args) => {
    expect((await computer(args)).isError).toBeFalsy();
    expect(os.sent.length).toBeGreaterThan(0);
  });

  it("whole text, in order, whatever is in it", async () => {
    const text = "A line longer than one piece, 日本語 and 👍🏽.\r\n\tNext\n";
    await computer({ action: "type", text });
    expect(os.sent.map((s) => s.slice("type ".length)).join("")).toBe(text);
  });

  it("pointing and scrolling over Agent X", async () => {
    os.at = () => AGENT_X;
    expect((await computer({ action: "move", x: 500, y: 500 })).isError).toBeFalsy();
    expect((await computer({ action: "scroll", dy: 2, x: 500, y: 500 })).isError).toBeFalsy();
    expect(os.sent).toEqual(["scroll"]);
  });

  it("opening the launcher and switching apps with Agent X in front", async () => {
    os.focus = () => AGENT_X;
    for (const keys of [["win"], ["win", "r"], ["alt", "tab"], ["playpause"]]) {
      expect((await computer({ action: "press", keys })).isError, keys.join("+")).toBeFalsy();
    }
  });

  it("the owner's own presses, from the phone or said to the orb", async () => {
    os.at = () => AGENT_X; os.focus = () => AGENT_X; os.waiting = 1;
    await driver.clickMouse({ by: "owner" });
    await driver.typeOnDesktop("hi there, all of it at once", undefined, "owner");
    await driver.pressKeys(["enter"], undefined, 0, "owner");
    expect(os.sent).toEqual(["click", "type hi there, all of it at once", "down Return", "up Return"]);
  });
});

describe("where it can't be told whose window it is", () => {
  const unknown: Array<[string, () => void]> = [
    ["the system gives no answer", () => { os.at = () => null; os.focus = () => null; }],
    ["the query fails", () => { const no = () => { throw new Error("gone"); }; os.at = no; os.focus = no; }],
    ["the notification popup, which draws every app's", () => { os.at = () => POPUP; os.focus = () => POPUP; }],
    ["the app runs without its desktop window", () => { delete process.env.LAX_PARENT_PID; }],
  ];
  it.each(unknown)("%s: refused only while an approval waits", async (_what, set) => {
    set();
    expect((await computer({ action: "click", x: 5, y: 5 })).isError).toBeFalsy();
    expect((await computer({ action: "press", keys: ["enter"] })).isError).toBeFalsy();
    os.sent = []; os.waiting = 1;
    for (const args of [{ action: "click", x: 5, y: 5 }, { action: "press", keys: ["enter"] }]) {
      const r = await computer(args);
      expect(r.status).toBe("blocked");
      expect(r.content).toMatch(/an approval is waiting for the user/);
    }
    expect(os.sent).toEqual([]);
  });

  it("another app's window takes presses while an approval waits", async () => {
    os.waiting = 1;
    expect((await computer({ action: "click", x: 5, y: 5 })).isError).toBeFalsy();
  });
});

describe("the facts it goes by", () => {
  it("is the app's process, never a title or a program's name", () => {
    expect(isOwnWindow({ pid: APP, program: "" }, String(APP))).toBe(true);
    expect(isOwnWindow({ ...AGENT_X, pid: OTHER }, String(APP))).toBe(false);
    expect(isOwnWindow({ pid: 9, program: "/System/Library/CoreServices/NotificationCenter.app/Contents/MacOS/NotificationCenter" }, String(APP))).toBeNull();
  });

  it("lets through only the chords the system takes", () => {
    for (const keys of [["win"], ["Windows", "x"], ["shift", "win", "s"], ["ctrl", "escape"], ["shift"]]) expect(goesToTheSystem(keys, "win32"), keys.join("+")).toBe(true);
    for (const keys of [["enter"], ["win", "enter"], ["win", "v"], ["alt", "f4"], ["ctrl", "tab"], ["cmd", "space"]]) expect(goesToTheSystem(keys, "win32"), keys.join("+")).toBe(false);
    for (const keys of [["cmd", "space"], ["command", "tab"], ["win"]]) expect(goesToTheSystem(keys, "darwin"), keys.join("+")).toBe(true);
    for (const keys of [["cmd", "enter"], ["space"], ["alt", "tab"]]) expect(goesToTheSystem(keys, "darwin"), keys.join("+")).toBe(false);
  });
});

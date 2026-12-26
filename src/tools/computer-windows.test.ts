/**
 * The `computer` window actions: which window a name means, switching to it,
 * opening an app (switching instead when it is already open), and waiting.
 * The OS is faked: the window list and focus (desktop-windows-win.ts) and the
 * keys the launcher is driven with (input-driver.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopWindow } from "./desktop-windows-win.js";

const os = vi.hoisted(() => ({
  windows: [] as DesktopWindow[] | null,
  /** Windows that appear once the launcher's Enter is pressed. */
  launches: [] as DesktopWindow[],
  focused: [] as string[],
  focusRefused: false,
  input: [] as string[],
  tabs: {} as Record<string, { name: string; selected: boolean }[]>,
  selected: [] as string[],
  tabRefused: false,
}));

vi.mock("./desktop-windows.js", () => ({
  openWindows: async () => os.windows && [...os.windows],
  bringWindowForward: async (w: DesktopWindow) => { os.focused.push(w.title); return !os.focusRefused; },
}));
vi.mock("./ui-automation.js", () => ({
  readTabs: async (id: string) => os.tabs[id] ?? [],
  selectTab: async (id: string, index: number) => { os.selected.push(`${id}#${index}`); return !os.tabRefused; },
}));
vi.mock("./input-driver.js", () => ({
  pressKeys: async (keys: string[]) => {
    os.input.push(`press ${keys.join("+")}`);
    if (keys[0] === "enter" && os.windows) os.windows.unshift(...os.launches);
  },
  typeOnDesktop: async (text: string) => { os.input.push(`type ${text}`); },
}));

const { MAX_WAIT_MS, openAppTool, switchToTool, waitTool, windowListText, windowNamed, windowsTool } = await import("./computer-windows.js");

let next = 0;
const win = (title: string, minimized = false): DesktopWindow => ({ id: String(++next), title, minimized, handle: {} });

beforeEach(() => {
  os.windows = [win("Local Agent X"), win("Issues - Google Chrome"), win("clock - Word"), win("Passwords - Notes", true)];
  os.launches = [];
  os.focused = [];
  os.focusRefused = false;
  os.input = [];
  os.tabs = {};
  os.selected = [];
  os.tabRefused = false;
});

describe("which open window a name means", () => {
  it("an app's own title suffix first, then the name as a word, then anywhere; nearer the front among equals", () => {
    const ws = [win("Word count tips - Google Chrome"), win("clock - Word"), win("Passwords - Notes")];
    expect(windowNamed(ws, "word")?.title).toBe("clock - Word");
    expect(windowNamed(ws, "Chrome")?.title).toBe("Word count tips - Google Chrome");
    expect(windowNamed([win("a - Google Chrome"), win("b - Google Chrome")], "chrome")?.title).toBe("a - Google Chrome");
  });

  it("is not fooled by the name inside another word, unless nothing better matches", () => {
    expect(windowNamed([win("Passwords - Notes"), win("doc - Word")], "word")?.title).toBe("doc - Word");
    expect(windowNamed([win("Passwords - Notes")], "word")?.title).toBe("Passwords - Notes");
    expect(windowNamed([win("Calculator")], "spotify")).toBeUndefined();
    expect(windowNamed([win("Calculator")], "  ")).toBeUndefined();
  });

  it("lists titles front first, minimized marked, capped", () => {
    expect(windowListText([win("A"), win("B", true)])).toBe('Open windows, front first (a browser\'s tabs under it):\n- "A"\n- "B" (minimized)');
    expect(windowListText(Array.from({ length: 25 }, (_, i) => win(`w${i}`)))).toMatch(/…and 5 more\.$/);
    expect(windowListText([])).toBe("No windows are open.");
  });
});

describe("computer windows / switch_to", () => {
  it("lists the open windows", async () => {
    expect((await windowsTool.execute({})).content).toContain('- "clock - Word"');
  });

  it("switches to the window a name means", async () => {
    const r = await switchToTool.execute({ name: "Word" });
    expect(r).toEqual({ content: 'Switched to "clock - Word".' });
    expect(os.focused).toEqual(["clock - Word"]);
  });

  it("with no match, says so and lists what is open, so the next step can choose", async () => {
    const r = await switchToTool.execute({ name: "Spotify" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('No open window or tab matches "Spotify"');
    expect(r.content).toContain('- "Issues - Google Chrome"');
  });

  it("says so when Windows refuses the foreground, instead of claiming it switched", async () => {
    os.focusRefused = true;
    const r = await switchToTool.execute({ name: "Chrome" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/would not bring/);
  });

  it("is blocked, not failed, where windows can't be listed", async () => {
    os.windows = null;
    expect((await windowsTool.execute({})).status).toBe("blocked");
    expect((await switchToTool.execute({ name: "Word" })).status).toBe("blocked");
  });
});

describe("a browser window's tabs", () => {
  const withTabs = () => {
    const gmail = win("Inbox - Gmail - Google Chrome");
    os.windows = [win("clock - Word"), win("Survey - Google Chrome"), gmail];
    os.tabs[gmail.id] = [{ name: "Inbox - Gmail", selected: true }, { name: "Funny cats - YouTube", selected: false }];
    return gmail;
  };

  it("lists them under their window, as page content, the showing one marked", async () => {
    withTabs();
    const r = await windowsTool.execute({});
    expect(r.content).toMatch(/- "Inbox - Gmail - Google Chrome"\n {4}tab "Inbox - Gmail" \(showing\)\n {4}tab "Funny cats - YouTube"/);
    expect(r.content).toContain("EXTERNAL_UNTRUSTED_CONTENT");
  });

  it("switches to a tab that is not showing in a window behind, by its name", async () => {
    const gmail = withTabs();
    const r = await switchToTool.execute({ name: "YouTube" });
    expect(r).toEqual({ content: 'Switched to the tab "Funny cats - YouTube".' });
    expect(os.focused).toEqual([gmail.title]);
    expect(os.selected).toEqual([`${gmail.id}#1`]);
  });

  it("a window that is the name wins over a tab", async () => {
    withTabs();
    await switchToTool.execute({ name: "Word" });
    expect(os.focused).toEqual(["clock - Word"]);
    expect(os.selected).toEqual([]);
  });

  it("says so when the tab won't come forward, instead of claiming it did", async () => {
    withTabs();
    os.tabRefused = true;
    const r = await switchToTool.execute({ name: "YouTube" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/would not come forward/);
  });
});

describe("computer open_app", () => {
  it("switches to the app when a window of it is already open, typing nothing", async () => {
    const r = await openAppTool.execute({ name: "word" });
    expect(r.content).toBe('"clock - Word" was already open; switched to it.');
    expect(os.input).toEqual([]);
  });

  it.runIf(process.platform === "win32")("opens it through the Start menu and names the window it opened", async () => {
    os.launches = [win("Spotify Premium")];
    const r = await openAppTool.execute({ name: "Spotify" });
    expect(os.input).toEqual(["press win", "type Spotify", "press enter"]);
    expect(r.content).toBe('Opened "Spotify Premium".');
  });

  it.runIf(process.platform === "win32")("names the window that is the app, not another that opened meanwhile", async () => {
    // Calculator's launch reported "Opened Local Agent X" (2026-12-18).
    os.launches = [win("Local Agent X"), win("Calculator")];
    const r = await openAppTool.execute({ name: "Calculator" });
    expect(r.content).toBe('Opened "Calculator".');
  });

  it("refuses an empty name without touching the keyboard", async () => {
    expect((await openAppTool.execute({ name: " " })).isError).toBe(true);
    expect(os.input).toEqual([]);
  });
});

describe("computer wait", () => {
  it("waits the time asked, within bounds, and stops when the turn does", async () => {
    vi.useFakeTimers();
    try {
      const p = waitTool.execute({ ms: 60_000 });
      await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
      expect((await p).content).toBe("Waited 10.0 s.");
      const stop = new AbortController();
      const q = waitTool.execute({ ms: 5000 }, stop.signal);
      stop.abort();
      expect((await q).content).toBe("Wait stopped.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns at once when the stop came before the wait began", async () => {
    vi.useFakeTimers();
    try {
      const p = waitTool.execute({ ms: 5000 }, AbortSignal.abort());
      expect(vi.getTimerCount()).toBe(0);
      expect((await p).content).toBe("Wait stopped.");
    } finally {
      vi.useRealTimers();
    }
  });
});

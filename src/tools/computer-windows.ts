/**
 * The `computer` actions that work with whole windows and apps instead of
 * pixels: list the open windows, switch to one by a word of its title, open an
 * app by name, and wait for something to load.
 *
 * Each saves model steps a pixel route spends: "open Word" was seven steps
 * and ~25 s (the Windows key, typing, a taskbar click, typing again, Enter,
 * then cursor moves used as waits), and Alt+Tab to "go back to Word" landed
 * on another window (live, 2026-12-18). Opening an app the way a person
 * does, through the Start menu or Spotlight, stays the route, done here in one
 * step; an app already open is switched to rather than opened twice.
 *
 * Driver errors are thrown, and input-tools.ts maps them as it maps its own,
 * so this module never imports that one.
 */
import type { ToolDefinition, ToolResult } from "../types.js";
import { pressKeys, typeOnDesktop } from "./input-driver.js";
import { bringWindowForward, openWindows, type DesktopWindow } from "./desktop-windows.js";
import { browserTabs, tabLines, tabNamed, type WindowTabs } from "./computer-tabs.js";
import { selectTab } from "./ui-automation.js";
import { wrapExternalContent } from "../sanitize.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { runWatched, watchedLine, watchSpecOf } from "./screen-watch.js";

/** A wait no longer than this: past it, look and decide again. */
export const MAX_WAIT_MS = 10_000;
const DEFAULT_WAIT_MS = 1000;
/** How long a launched app gets to show its window before the step reports. */
const LAUNCH_WINDOW_MS = 8000;
/** How long a new window that doesn't name the app waits for one that does. */
const OTHER_WINDOW_GRACE_MS = 1500;
/** The launcher's search box needs a moment to open, and its results to fill. */
const LAUNCHER_OPEN_MS = 400;
const LAUNCHER_RESULTS_MS = 700;
/** At most this many titles in a list the model reads. */
const LISTED_MAX = 20;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/**
 * The open window `name` means, or undefined. A title that is the name, or
 * ends with " - name" (how apps title their windows: "clock - Word"), beats
 * one holding it as a word, which beats one holding it anywhere; among
 * equals, the one nearer the front.
 */
export function windowNamed(windows: readonly DesktopWindow[], name: string): DesktopWindow | undefined {
  const rank = nameRanker(name);
  if (!rank) return undefined;
  let best: DesktopWindow | undefined;
  let bestRank = 3;
  for (const w of windows) {
    const r = rank(w.title);
    if (r < bestRank) { best = w; bestRank = r; }
  }
  return best;
}

/**
 * How well a label answers to `name`: 0 it is the name (or ends " - name"),
 * 1 it holds the name as a word, 2 anywhere, 3 not at all. Null for an empty
 * name. Windows' titles and controls' names are both matched with it.
 */
export function nameRanker(name: string): ((label: string) => number) | null {
  const want = name.trim().toLowerCase();
  if (!want) return null;
  const word = new RegExp(`(^|[^\\p{L}\\p{N}])${want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u");
  return (label: string): number => {
    const t = label.toLowerCase();
    if (t === want || t.endsWith(` - ${want}`)) return 0;
    if (word.test(t)) return 1;
    return t.includes(want) ? 2 : 3;
  };
}

/** The titles, one a line, as the model reads them. */
export function windowListText(windows: readonly DesktopWindow[], withTabs: readonly WindowTabs[] = []): string {
  if (windows.length === 0) return "No windows are open.";
  const shown = windows.slice(0, LISTED_MAX).flatMap((w) => [
    `- ${JSON.stringify(w.title)}${w.minimized ? " (minimized)" : ""}`,
    ...tabLines(withTabs.find((t) => t.win.id === w.id)?.tabs ?? []),
  ]);
  const more = windows.length > LISTED_MAX ? `\n…and ${windows.length - LISTED_MAX} more.` : "";
  return `Open windows, front first (a browser's tabs under it):\n${shown.join("\n")}${more}`;
}

/** The list as the model reads it: titles are pages' and documents' own words, so external content. */
async function windowList(windows: readonly DesktopWindow[]): Promise<string> {
  return wrapExternalContent(windowListText(windows, await browserTabs(windows)), "open windows");
}

const NO_WINDOW_LIST: ToolResult = {
  content: "Windows can't be listed here: this works on Windows, and on a Mac once Agent X has Accessibility permission.",
  isError: true,
  status: "blocked",
  metadata: { layer: "input-driver", recovery: "Switch windows with the keyboard (Cmd+Tab on macOS) and look. On a Mac, Accessibility is in System Settings > Privacy & Security; Agent X must be reopened after it is turned on." },
};

async function switchTo(win: DesktopWindow): Promise<ToolResult> {
  if (await bringWindowForward(win)) return { content: `Switched to ${JSON.stringify(win.title)}.` };
  const [os, bar] = process.platform === "darwin" ? ["macOS", "Dock"] : ["Windows", "taskbar"];
  return { content: `${os} would not bring ${JSON.stringify(win.title)} to the front. Click it on the ${bar} instead.`, isError: true };
}

/** Bring a browser window forward and the tab in it. */
async function switchToTab(win: DesktopWindow, index: number, tabName: string): Promise<ToolResult> {
  const front = await switchTo(win);
  if (front.isError) return front;
  return (await selectTab(win.id, index))
    ? { content: `Switched to the tab ${JSON.stringify(tabName)}.` }
    : { content: `Brought its window forward, but the tab ${JSON.stringify(tabName)} would not come forward. Click it in the tab strip.`, isError: true };
}

export const windowsTool: ToolDefinition = {
  name: "computer_windows",
  description: "List the open windows, front first, as Alt+Tab shows them, with each browser window's tabs (Windows and macOS).",
  parameters: { type: "object", properties: {}, required: [] },
  async execute() {
    const windows = await openWindows();
    return windows ? { content: await windowList(windows) } : NO_WINDOW_LIST;
  },
};

export const switchToTool: ToolDefinition = {
  name: "computer_switch_to",
  description:
    "Bring an open window, or a browser tab in any window, to the front by a word of its title (\"Word\", \"Chrome\", " +
    "\"YouTube\"), restoring it if minimized. Faster and surer than Alt+Tab or clicking a tab. When nothing matches, " +
    "the result lists the open windows and their tabs (Windows and macOS).",
  parameters: {
    type: "object",
    properties: { name: { type: "string", description: "A word of the window's title, or the app's name" } },
    required: ["name"],
  },
  async execute(args) {
    const windows = await openWindows();
    if (!windows) return NO_WINDOW_LIST;
    const name = String(args.name ?? "");
    const rank = nameRanker(name);
    const win = windowNamed(windows, name);
    // A window that is the name wins outright; otherwise a tab that answers better is the one meant.
    if (win && rank?.(win.title) === 0) return switchTo(win);
    const withTabs = rank ? await browserTabs(windows) : [];
    const tab = rank ? tabNamed(withTabs, rank) : undefined;
    if (tab && (!win || tab.rank < rank!(win.title))) return switchToTab(tab.win, tab.index, tab.name);
    if (!win) return { content: `No open window or tab matches ${JSON.stringify(name)}. ${wrapExternalContent(windowListText(windows, withTabs), "open windows")}`, isError: true };
    return switchTo(win);
  },
};

/** The keys that open the OS's app search, or null where there is none to use. */
function launcherKeys(platform: NodeJS.Platform): string[] | null {
  if (platform === "win32") return ["win"];
  if (platform === "darwin") return ["cmd", "space"];
  return null;
}

/** Wait for a window that was not open before, and give it; null if none came. */
/**
 * The window a launch opened: a new one whose title names the app, as soon as
 * one shows. Another new window (a splash, or one some other program opened
 * meanwhile: Calculator's launch reported "Opened Local Agent X", 2026-12-18)
 * stands in only once OTHER_WINDOW_GRACE_MS pass with none that names it.
 */
export async function newWindow(before: ReadonlySet<string>, name: string, signal?: AbortSignal): Promise<DesktopWindow | null> {
  const deadline = Date.now() + LAUNCH_WINDOW_MS;
  let other: { win: DesktopWindow; at: number } | null = null;
  while (Date.now() < deadline && !signal?.aborted) {
    await sleep(250, signal);
    const fresh = ((await openWindows()) ?? []).filter((w) => !before.has(w.id));
    const named = windowNamed(fresh, name);
    if (named) return named;
    if (!other && fresh[0]) other = { win: fresh[0], at: Date.now() };
    if (other && Date.now() - other.at >= OTHER_WINDOW_GRACE_MS) return other.win;
  }
  return other?.win ?? null;
}

export const openAppTool: ToolDefinition = {
  name: "computer_open_app",
  description:
    "Open an app by name (\"Word\", \"Calculator\", \"Spotify\") the way a person does: the Start menu on Windows, " +
    "Spotlight on macOS, then Enter. If a window of that app is already open, switches to it instead of opening " +
    "another. Waits for the app's window before returning.",
  parameters: {
    type: "object",
    properties: { name: { type: "string", description: "The app's name as the Start menu or Spotlight knows it" } },
    required: ["name"],
  },
  async execute(args, signal) {
    const name = String(args.name ?? "").trim();
    if (!name) return { content: "Give the app's name.", isError: true };
    const before = await openWindows();
    const open = before && windowNamed(before, name);
    if (open) {
      const switched = await switchTo(open);
      return switched.isError ? switched : { content: `${JSON.stringify(open.title)} was already open; switched to it.` };
    }
    const keys = launcherKeys(process.platform);
    if (!keys) {
      return {
        content: "No app launcher to drive on this system.", isError: true, status: "blocked",
        metadata: { layer: "input-driver", recovery: "Open the app from the desktop by sight: look, then click its icon." },
      };
    }
    await pressKeys(keys, signal);
    await sleep(LAUNCHER_OPEN_MS, signal);
    await typeOnDesktop(name, signal);
    await sleep(LAUNCHER_RESULTS_MS, signal);
    await pressKeys(["enter"], signal);
    if (!before) { await sleep(1500, signal); return { content: `Searched for ${JSON.stringify(name)} and pressed Enter.` }; }
    const fresh = await newWindow(new Set(before.map((w) => w.id)), name, signal);
    return fresh
      ? { content: `Opened ${JSON.stringify(fresh.title)}.` }
      : { content: `Searched for ${JSON.stringify(name)} and pressed Enter; no new window appeared within ${LAUNCH_WINDOW_MS / 1000} s. Look before trying again.` };
  },
};

export const waitTool: ToolDefinition = {
  name: "computer_wait",
  description: `Wait for something to load or play, up to ${MAX_WAIT_MS / 1000} s (ms, default ${DEFAULT_WAIT_MS}). Pass look:true to see the screen after. ` +
    "With until:'changes' (and the area x, y to to_x, to_y) or until:'still', the wait ends the moment that happens.",
  parameters: {
    type: "object",
    properties: {
      ms: { type: "number", description: `Milliseconds to wait (max ${MAX_WAIT_MS})` },
      until: { type: "string", enum: ["none", "changes", "still"] },
    },
    required: [],
  },
  async execute(args, signal) {
    const asked = Number(args.ms);
    const ms = Math.min(MAX_WAIT_MS, Math.max(100, Number.isFinite(asked) ? Math.round(asked) : DEFAULT_WAIT_MS));
    const watch = watchSpecOf(args);
    if (typeof watch === "string") return { content: watch, isError: true };
    if (watch) {
      const watched = await runWatched(watch, sessionIdOf(args) ?? "default", signal, (s) => sleep(ms, s));
      if (typeof watched === "string") return { content: watched, isError: true };
      return { content: watched.firedAtMs !== undefined ? watchedLine(watch, watched) : `Waited ${(ms / 1000).toFixed(1)} s. ${watchedLine(watch, watched)}` };
    }
    await sleep(ms, signal);
    return { content: signal?.aborted ? "Wait stopped." : `Waited ${(ms / 1000).toFixed(1)} s.` };
  },
};

/**
 * A browser window's tabs, for the `computer` window actions: listed under
 * their window, and switched to by name.
 *
 * A window's title is only its showing tab, so "do I have YouTube open?"
 * looked at three Chrome windows' titles, saw none, and said no; told it
 * was there, it found the tab in a screenshot and clicked it five times
 * without it coming forward, then pressed tab shortcuts and landed in the
 * wrong window (live, 2026-12-18). The tabs come from UI Automation
 * on Windows and the Mac's Accessibility API (ui-automation.ts), minimized
 * windows' too, and a tab is brought forward with the tab strip's own
 * Select (Windows) or press (Mac), no mouse.
 */
import type { DesktopWindow } from "./desktop-windows-win.js";
import { readTabs, type UiTab } from "./ui-automation.js";

/** A browser window's title ends with its browser's name (on a Mac the
 *  reader adds the app's name: mac-accessibility.ts). */
const BROWSER_TITLE = /(?: - | — )(?:Google Chrome|Microsoft\u200b? Edge|Brave|Brave Browser|Opera|Vivaldi|Safari|Arc|Firefox)$|Mozilla Firefox$/u;
/** At most this many browser windows are read for their tabs. */
const BROWSERS_READ_MAX = 6;
/** At most this many tabs listed under one window. */
const TABS_LISTED_MAX = 15;

export function isBrowserWindow(title: string): boolean {
  return BROWSER_TITLE.test(title);
}

export interface WindowTabs { win: DesktopWindow; tabs: UiTab[] }

/** The tabs of the open browser windows, front first. A window whose tabs
 *  can't be read is left out; the list still names it. */
export async function browserTabs(windows: readonly DesktopWindow[]): Promise<WindowTabs[]> {
  const out: WindowTabs[] = [];
  for (const win of windows.filter((w) => isBrowserWindow(w.title)).slice(0, BROWSERS_READ_MAX)) {
    try {
      const tabs = await readTabs(win.id);
      if (tabs && tabs.length > 1) out.push({ win, tabs });
    } catch { /* a window whose tabs won't read keeps its title line alone */ }
  }
  return out;
}

/** The lines listing a window's tabs, under its own line. */
export function tabLines(tabs: readonly UiTab[]): string[] {
  const lines = tabs.slice(0, TABS_LISTED_MAX).map((t) => `    tab ${JSON.stringify(t.name)}${t.selected ? " (showing)" : ""}`);
  if (tabs.length > TABS_LISTED_MAX) lines.push(`    …and ${tabs.length - TABS_LISTED_MAX} more tabs`);
  return lines;
}

export interface TabMatch { win: DesktopWindow; index: number; name: string; rank: number }

/** The tab `rank` scores best (0 best, 3 no match), nearer the front on a tie. */
export function tabNamed(withTabs: readonly WindowTabs[], rank: (label: string) => number): TabMatch | undefined {
  let best: TabMatch | undefined;
  for (const { win, tabs } of withTabs) {
    tabs.forEach((t, index) => {
      const r = rank(t.name);
      if (r < 3 && (!best || r < best.rank)) best = { win, index, name: t.name, rank: r };
    });
  }
  return best;
}

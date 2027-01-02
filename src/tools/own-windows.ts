/**
 * Agent X's own windows are never the `computer` tool's to click or type in:
 * they hold the Approve button the agent is asked at, and the settings that
 * say what it may do. Asked of the operating system at the moment of each
 * press (input-driver.ts), after the pointer has arrived: which process owns
 * the window a press there would land on, or the one that has the keyboard.
 * Every window of the desktop app (chat, orb, dialogs, menus, its built-in
 * browser) belongs to Electron's main process, whose pid the server is
 * spawned with, so a window's title or look decides nothing.
 *
 * Where that can't be told, a press is refused only while an approval is
 * waiting, the one time it could be answered by it:
 *   - the OS gave no answer, or the app does not run as a desktop app (then its
 *     page is in an ordinary browser, and no pid says which windows are its own);
 *   - the window is a web browser's: the page in it may be Agent X's own (the
 *     app menu's "Open in Browser"), signed in as the owner. Browsers are the
 *     apps the system has registered to open http addresses, so one that
 *     nobody registered is taken for any other app;
 *   - the window is the system's notification popup, which shows every app's
 *     notifications, Agent X's "Approval needed" among them, as its own.
 *   - Linux: no answer is asked for, and the driver does not run there at all
 *     (inputPlatformSupported).
 *
 * Looking is not held back: screenshots, reading controls, moving the pointer
 * and scrolling work over Agent X as over any app. Nor is the owner: the
 * phone's remote control and a spoken key command pass `by: "owner"`.
 */
import { DESKTOP_ENV } from "../desktop-contract/env.js";
import type { ToolResult } from "../types.js";
import { focusedProcess, processAtPoint, type WindowProcess } from "./window-process-win.js";
import { isRegisteredBrowser } from "./registered-browsers-win.js";
import { readMacFocusedProcess, readMacProcessAtPoint } from "./ui-automation.js";

/** Who makes a press: the model's tool call, or the owner through the app. */
export type PressedBy = "model" | "owner";

/** The programs that draw the system's notification popups. */
const NOTIFICATION_HOSTS = /[\\/](?:ShellExperienceHost\.exe|NotificationCenter)$/i;

/** A press refused because it would land on Agent X itself, or might. `done` is
 *  what the same action had already pressed, which the refusal must not hide. */
export class OwnWindowError extends Error {
  readonly result: ToolResult;
  constructor(message: string, private readonly recovery: string) {
    super(message);
    this.name = "OwnWindowError";
    this.result = { content: message, isError: true, status: "blocked", metadata: { layer: "input-driver", recovery } };
  }
  after(done: string): OwnWindowError { return new OwnWindowError(`${this.message} ${done}`, this.recovery); }
}

/** Is this window Agent X's: yes, no, or null when that can't be told. */
export function isOwnWindow(win: WindowProcess | null, desktopPid = process.env[DESKTOP_ENV.PARENT_PID]): boolean | null {
  if (!win || !desktopPid) return null;
  if (String(win.pid) === desktopPid) return true;
  return NOTIFICATION_HOSTS.test(win.program) ? null : false;
}

async function approvalWaiting(): Promise<boolean> {
  // Loaded when needed: the approval manager reaches most of the server.
  return (await import("../approval-manager.js")).getApprovalManager().pendingCount() > 0;
}

/** The OS's answer, or null when it has none to give. */
async function asked(win: () => WindowProcess | null, mac: () => Promise<WindowProcess | null>): Promise<WindowProcess | null> {
  try {
    if (process.platform === "win32") return win();
    return process.platform === "darwin" ? await mac() : null;
  } catch {
    return null; // the reader stopped or timed out: as good as no answer
  }
}

/** Is this a web browser's window; null when that can't be told. */
function isBrowserWindow(win: WindowProcess): boolean | null {
  try {
    return process.platform === "win32" ? isRegisteredBrowser(win.program) : win.browser ?? null;
  } catch {
    return null;
  }
}

async function refuseIfOwn(win: WindowProcess | null, own: string, recovery: string): Promise<void> {
  const mine = isOwnWindow(win);
  if (mine) throw new OwnWindowError(own, recovery);
  if (!await approvalWaiting()) return;
  const browser = win && mine === false ? isBrowserWindow(win) : null;
  if (browser === false) return;
  throw new OwnWindowError(
    `Refused: an approval is waiting for the user, and this could land on it: ${browser
      ? "this is a web browser's window, and Local Agent X can be open in it."
      : "the computer can't say whose window is there."}`,
    "Wait for the user to answer the approval, then try again. You may still look at the screen, and work in other apps.",
  );
}

/** Throws when a mouse press at this desktop point would land on Agent X. */
export async function refusePressOnOwnWindow(at: { x: number; y: number }): Promise<void> {
  await refuseIfOwn(
    await asked(() => processAtPoint(at.x, at.y), () => readMacProcessAtPoint(at.x, at.y)),
    "Refused: that is Local Agent X's own window. You can look at it, but only the user clicks in it.",
    "If another app is behind it, bring that one to the front (switch_to) and aim again. To change something in Local Agent X use your own tools, or ask the user.",
  );
}

/** Throws when these keys, pressed together now, would be typed into Agent X. */
export async function refuseKeysToOwnWindow(keys: readonly string[] = [], platform: NodeJS.Platform = process.platform): Promise<void> {
  if (keys.length > 0 && goesToTheSystem(keys, platform)) return;
  await refuseIfOwn(
    await asked(focusedProcess, readMacFocusedProcess),
    "Refused: Local Agent X's own window has the keyboard, and only the user types in it.",
    "Bring the app you mean to the front first (switch_to or open_app), then type. To change something in Local Agent X use your own tools, or ask the user.",
  );
}

const KEY_NAMES: Readonly<Record<string, string>> = {
  control: "ctrl", option: "alt", opt: "alt", windows: "win", super: "win", meta: "win", command: "cmd", escape: "esc", spacebar: "space",
};
const MODIFIERS = new Set(["ctrl", "alt", "shift", "win", "cmd"]);
const MEDIA_KEYS = new Set(["playpause", "mute", "volumeup", "volumedown", "nexttrack", "prevtrack"]);
const chord = (keys: Iterable<string>): string => [...new Set(keys)].sort().join("+");
/** What the system itself takes, whichever window is in front. Named one by one: a chord it does not take goes on to the window
 *  (the Windows key with Enter presses the button that has the focus). */
const SYSTEM_CHORDS: Readonly<Partial<Record<NodeJS.Platform, ReadonlySet<string>>>> = {
  win32: new Set([
    ["alt", "tab"], ["alt", "shift", "tab"], ["alt", "esc"], ["ctrl", "esc"], ["ctrl", "shift", "esc"], ["win", "tab"], ["win", "shift", "s"],
    ..."resqdmix0123456789".split("").map((key) => ["win", key]),
  ].map(chord)),
  darwin: new Set([["cmd", "space"], ["cmd", "tab"], ["cmd", "shift", "tab"]].map(chord)),
};

/** Do these keys go to the system, not to the window that has the keyboard: the
 *  launcher, the app switcher, a media key? That is how another app is opened
 *  while the user is looking at Agent X. Modifiers alone press nothing. */
export function goesToTheSystem(keys: readonly string[], platform: NodeJS.Platform): boolean {
  const names = keys.map((key) => {
    const name = key.trim().toLowerCase();
    const plain = KEY_NAMES[name] ?? name;
    return platform === "darwin" && plain === "win" ? "cmd" : plain;
  });
  if (names.every((n) => MODIFIERS.has(n))) return true;
  if (names.length === 1 && MEDIA_KEYS.has(names[0])) return true;
  return SYSTEM_CHORDS[platform]?.has(chord(names)) ?? false;
}

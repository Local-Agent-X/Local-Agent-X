// Global hotkey registration (CommandOrControl+Shift+Space by default —
// surfaces the window from anywhere) and native OS notifications. Both
// are app-wide concerns, not tied to a specific window instance.

import { globalShortcut, Notification, nativeImage } from "electron";
import { existsSync } from "fs";
import { ICON_PATH } from "./config";
import { takeOverToastSound } from "./notification-sound";
import { getSetting } from "./settings";
import { panicAbortServer } from "./server-process";
import { setControlGlow } from "./control-glow";
import { bringToFront, getMainWindow } from "./window";
import { DRIVE_HOTKEY, toggleDriveMode, wireDriveOrbIpc } from "./drive-orb";
import { wireMacPermissionIpc } from "./mac-permission-sheet";

/**
 * Claim one global shortcut. Windows refuses a combination another app holds
 * by returning false, not by throwing, so the answer is checked: a refused
 * shortcut is reported, never logged as registered.
 */
export function claimShortcut(what: string, accelerator: string, action: () => void): boolean {
  let ok = false;
  try {
    ok = globalShortcut.register(accelerator, action);
  } catch (err) {
    console.error(`[desktop] ${what} hotkey ${accelerator} is not a valid shortcut:`, err);
    return false;
  }
  if (ok) console.log(`[desktop] ${what} hotkey registered: ${accelerator}`);
  else console.error(`[desktop] ${what} hotkey ${accelerator} is held by another app; it does nothing in Agent X`);
  return ok;
}

/** Every app-wide shortcut: show/hide Agent X, the panic stop, drive mode.
 *  The ones another app holds are named in one toast. */
export function registerGlobalHotkeys(toggleWindow: () => void): void {
  wireDriveOrbIpc();
  wireMacPermissionIpc();
  const taken: string[] = [];
  const claim = (what: string, accelerator: string, action: () => void) => {
    if (!claimShortcut(what, accelerator, action)) taken.push(`${shortcutLabel(accelerator)} (${what})`);
  };
  claim("Show/hide", getSetting("globalHotkey"), toggleWindow);
  claim("Panic stop", PANIC_HOTKEY, panicStop);
  claim("Handler mode", DRIVE_HOTKEY, toggleDriveMode);
  if (taken.length) {
    showNotification("A hotkey is taken", `Another app already uses ${taken.join(", ")}, so it does nothing in Agent X.`);
  }
}

/** An accelerator as this platform's keyboard spells it. */
export function shortcutLabel(accelerator: string): string {
  return accelerator.replace(/CommandOrControl/g, process.platform === "darwin" ? "Cmd" : "Ctrl");
}

// The PANIC kill switch — a GLOBAL accelerator so it fires even while the agent
// drives another app's window (you can't reliably click a UI stop button the
// agent is fighting you for). Firing it aborts the run AND disarms computer
// control. Default ⌘/Ctrl+Shift+\; a configurable binding is a later step.
const PANIC_HOTKEY = "CommandOrControl+Shift+\\";

function panicStop(): void {
  console.warn("[desktop] PANIC hotkey — aborting run + disarming computer control");
  panicAbortServer();
  setControlGlow(false);
  showNotification("Agent stopped", "The panic hotkey aborted the run and turned off computer control.");
}

// A shown toast stays referenced until it closes: Electron drops the click
// handler of a Notification that was garbage-collected, so a click on an
// older toast did nothing.
const shown = new Set<Notification>();

/**
 * A native toast. Clicking it brings LAX to the front (restored if minimized)
 * and then runs `onClick`, if given. Returns the toast so its owner can close
 * it, or null where the OS has no notifications.
 */
export function showNotification(title: string, body: string, onClick?: () => void): Notification | null {
  if (!Notification.isSupported()) return null;
  const icon = existsSync(ICON_PATH) ? nativeImage.createFromPath(ICON_PATH) : undefined;
  // The user's sound plays (or none does) in place of the OS chime.
  const toast = new Notification({ title, body, icon, silent: takeOverToastSound() });
  shown.add(toast);
  toast.on("click", () => {
    shown.delete(toast);
    bringToFront();
    try { onClick?.(); } catch (e) { console.warn("[desktop] toast click handler failed:", e); }
  });
  toast.on("close", () => { shown.delete(toast); });
  toast.show();
  return toast;
}

/**
 * A toast about one chat (a reply finished, a worker reported, an item needs
 * the user). Clicking it brings LAX forward and opens that chat: the renderer
 * gets `focus-chat` with the chat's id. Without an id it is a plain toast.
 */
export function showChatNotification(title: string, body: string, chatId?: unknown): Notification | null {
  if (typeof chatId !== "string" || chatId === "") return showNotification(title, body);
  return showNotification(title, body, () => {
    getMainWindow()?.webContents.send("focus-chat", { sessionId: chatId });
  });
}

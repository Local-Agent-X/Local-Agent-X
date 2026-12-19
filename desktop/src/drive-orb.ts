// Drive mode: Agent X steps out of the way and leaves only its orb on screen.
//
// The hotkey hides the main window and opens a small transparent window at the
// top centre of the screen with the voice orb, a status pill and the reply
// bubble (public/drive-orb.html), in a chat of its own (`drive-…`, which the
// server gives the desktop tools and a drive brief: src/drive-mode/). It never
// takes focus, so the agent's keystrokes land in the app it is driving and not
// in Agent X; its content is protected from capture, so the agent's own
// screenshots don't show it; it is dragged by the orb, and clicks pass through
// its empty corners. The same hotkey, or the pill's close button, brings the
// main window back. It listens while it is up: the microphone is granted to
// this window's own page (session-permissions.ts), and since it never takes
// focus, its audio may start without a click. Coming back, Agent X opens the
// drive chat, where the whole of every reply can be read.
import { BrowserWindow, ipcMain, screen, type WebContents } from "electron";
import { join } from "path";
import { reloadLAXConfig } from "./config";
import { openPermissionSheet } from "./mac-permission-sheet";
import { missingPermissions } from "./mac-permissions";
import { bringToFront, getMainWindow } from "./window";

// Ctrl+Alt+Space is the Claude app's quick-chat shortcut, and Ctrl+Shift+H is
// VS Code's Replace in Files; Ctrl+Alt+H (H for Handler) takes neither, and is
// apart from Agent X's own show/hide (Ctrl+Shift+Space).
export const DRIVE_HOTKEY = "CommandOrControl+Alt+H";
const ORB_SIZE = { width: 360, height: 280 };

let orb: BrowserWindow | null = null;
let driveSessionId = "";

/** A new drive chat's id: its own chat, so a turn carries only what was said
 *  to the orb, not the history of whatever chat happened to be open. The
 *  prefix is src/drive-mode's DRIVE_SESSION_PREFIX. */
export function newDriveSessionId(now = Date.now()): string {
  return `drive-${now}`;
}

/** Show the drive chat in the main window, once the server has it: a chat
 *  nobody spoke in never existed, and the window stays where it was. */
function openDriveChatInMain(sessionId: string): void {
  const main = getMainWindow();
  if (!main || main.isDestroyed() || !sessionId) return;
  const id = JSON.stringify(sessionId);
  void main.webContents.executeJavaScript(`(async () => {
    if (typeof syncChatsFromServer === 'function') await syncChatsFromServer();
    if (typeof chats !== 'undefined' && chats.some((c) => c.id === ${id}) && typeof selectChat === 'function') selectChat(${id});
  })()`, true).catch(() => { /* the page is reloading: it opens on its own last chat */ });
}

function openOrb(sessionId: string): BrowserWindow {
  const area = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    ...ORB_SIZE,
    x: Math.round(area.x + (area.width - ORB_SIZE.width) / 2), y: area.y + 8,
    // A tool window on Windows: off Alt+Tab, so the agent's own window list
    // (src/tools/desktop-windows-win.ts) never offers the orb as an app to
    // switch to; it was listed first, as "Handler mode" (2026-12-18).
    ...(process.platform === "win32" ? { type: "toolbar" } : {}),
    frame: false, transparent: true, resizable: false, focusable: false, skipTaskbar: true,
    hasShadow: false, show: false, alwaysOnTop: true,
    webPreferences: {
      preload: join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true,
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setContentProtection(true);
  win.setIgnoreMouseEvents(true, { forward: true });
  const { port, authToken } = reloadLAXConfig();
  const query = new URLSearchParams({ token: authToken, session: sessionId });
  void win.loadURL(`http://127.0.0.1:${port}/drive-orb.html?${query}`);
  win.once("ready-to-show", () => { if (!win.isDestroyed()) win.showInactive(); });
  win.on("closed", () => { if (orb === win) orb = null; });
  return win;
}

/** The orb window's page: the one other window granted the microphone. */
export function isDriveOrbContents(webContents: WebContents | null): boolean {
  return !!webContents && !!orb && !orb.isDestroyed() && webContents === orb.webContents;
}

export function driveModeOn(): boolean {
  return !!orb && !orb.isDestroyed();
}

/** Hide Agent X and show the orb, in a new drive chat. On a Mac missing a
 *  grant the orb needs (mouse and keyboard, the screen, the microphone), the
 *  guided permission sheet opens instead and starts Handler mode once done. */
export function enterDriveMode(): void {
  if (driveModeOn()) return;
  if (missingPermissions().length > 0) {
    openPermissionSheet(enterDriveMode);
    return;
  }
  driveSessionId = newDriveSessionId();
  orb = openOrb(driveSessionId);
  getMainWindow()?.hide();
}

/** Close the orb and bring Agent X back, on the drive chat. */
export function exitDriveMode(): void {
  if (orb && !orb.isDestroyed()) orb.destroy();
  orb = null;
  bringToFront();
  openDriveChatInMain(driveSessionId);
}

export function toggleDriveMode(): void {
  if (driveModeOn()) exitDriveMode();
  else enterDriveMode();
}

let ipcWired = false;

/** The orb page's two requests (preload.ts `desktop.driveOrb`), wired once.
 *  The hotkey is claimed with the app's others (hotkey-notifications.ts). */
export function wireDriveOrbIpc(): void {
  if (ipcWired) return;
  ipcWired = true;
  ipcMain.on("drive-orb:exit", (e) => { if (orb && e.sender === orb.webContents) exitDriveMode(); });
  ipcMain.on("drive-orb:mouse-through", (e, through: unknown) => {
    if (orb && e.sender === orb.webContents) orb.setIgnoreMouseEvents(through === true, { forward: true });
  });
}

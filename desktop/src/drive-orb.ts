// Drive mode: Agent X steps out of the way and leaves only its orb on screen.
//
// The hotkey hides the main window and opens a small transparent window at the
// top centre of the screen with the voice orb, a status pill and the reply
// bubble (public/drive-orb.html), following the chat that was open. It never
// takes focus, so the agent's keystrokes land in the app it is driving and not
// in Agent X; its content is protected from capture, so the agent's own
// screenshots don't show it; it is dragged by the orb, and clicks pass through
// its empty corners. The same hotkey, or the pill's close button, brings the
// main window back. It listens while it is up: the microphone is granted to
// this window's own page (session-permissions.ts), and since it never takes
// focus, its audio may start without a click.
import { BrowserWindow, globalShortcut, ipcMain, screen, type WebContents } from "electron";
import { join } from "path";
import { reloadLAXConfig } from "./config";
import { bringToFront, getMainWindow } from "./window";

export const DRIVE_HOTKEY = "CommandOrControl+Alt+Space";
const ORB_SIZE = { width: 360, height: 250 };

let orb: BrowserWindow | null = null;

/** The chat the main window has open, read from its page. */
async function openChatId(): Promise<string> {
  const main = getMainWindow();
  if (!main || main.isDestroyed()) return "";
  try {
    const id: unknown = await main.webContents.executeJavaScript(
      "(typeof activeChat !== 'undefined' && activeChat && activeChat.id) || ''", true);
    return typeof id === "string" ? id : "";
  } catch {
    return ""; // the page is still loading or is the splash: the orb says to open a chat
  }
}

function openOrb(sessionId: string): BrowserWindow {
  const area = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    ...ORB_SIZE,
    x: Math.round(area.x + (area.width - ORB_SIZE.width) / 2), y: area.y + 8,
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

/** Hide Agent X and show the orb over the open chat. */
export async function enterDriveMode(): Promise<void> {
  if (driveModeOn()) return;
  const sessionId = await openChatId();
  orb = openOrb(sessionId);
  getMainWindow()?.hide();
}

/** Close the orb and bring Agent X back. */
export function exitDriveMode(): void {
  if (orb && !orb.isDestroyed()) orb.destroy();
  orb = null;
  bringToFront();
}

export function toggleDriveMode(): void {
  if (driveModeOn()) exitDriveMode();
  else void enterDriveMode();
}

let ipcWired = false;

/** The hotkey and the orb page's two requests (preload.ts `desktop.driveOrb`).
 *  Called again after a hotkey change unregisters every shortcut; the page's
 *  requests are wired once. */
export function registerDriveMode(): void {
  try {
    globalShortcut.register(DRIVE_HOTKEY, toggleDriveMode);
    console.log(`[desktop] Drive mode hotkey registered: ${DRIVE_HOTKEY}`);
  } catch (err) {
    console.error(`[desktop] Failed to register drive mode hotkey ${DRIVE_HOTKEY}:`, err);
  }
  if (ipcWired) return;
  ipcWired = true;
  ipcMain.on("drive-orb:exit", (e) => { if (orb && e.sender === orb.webContents) exitDriveMode(); });
  ipcMain.on("drive-orb:mouse-through", (e, through: unknown) => {
    if (orb && e.sender === orb.webContents) orb.setIgnoreMouseEvents(through === true, { forward: true });
  });
}

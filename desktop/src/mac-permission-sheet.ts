// The guided macOS permission setup: a sheet with a card per grant
// (mac-permissions.ts), each with Allow, turning to Done as soon as macOS
// reports the grant. Allow asks macOS the one way that grant allows, opens its
// System Settings pane, and, for the two granted by switching Agent X on in a
// list, shows a small panel below with Agent X's tile to drag into that list.
// Handler mode opens the sheet in place of the orb while a grant is missing
// (drive-orb.ts); Settings' System Permissions card opens it on request.
//
// macOS applies a Screen Recording grant only to a freshly started app, so
// once it has been asked for here the sheet offers Quit & Reopen.
import { app, BrowserWindow, ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { join } from "path";
import { reloadLAXConfig } from "./config";
import {
  MAC_PERMISSIONS, appBundlePath, askForPermission, grantedByDragging, isMacPermission,
  openPermissionPane, permissionStatus, type MacPermission, type PermissionStatus,
} from "./mac-permissions";
import { getMainWindow } from "./window";

const SHEET_SIZE = { width: 520, height: 560 };
const HELPER_SIZE = { width: 440, height: 168 };
const POLL_MS = 1000;

export interface SheetState {
  statuses: Record<MacPermission, PermissionStatus>;
  /** Screen Recording was asked for here: it takes effect after a restart. */
  reopenNeeded: boolean;
  appName: string;
}

let sheet: BrowserWindow | null = null;
let helper: BrowserWindow | null = null;
let helperKind: MacPermission | null = null;
let poll: ReturnType<typeof setInterval> | null = null;
let askedForScreen = false;
let afterSetup: (() => void) | null = null;

function statuses(): Record<MacPermission, PermissionStatus> {
  return Object.fromEntries(MAC_PERMISSIONS.map((kind) => [kind, permissionStatus(kind)])) as Record<MacPermission, PermissionStatus>;
}

/** What the sheet shows: every grant, and whether only a restart is left. */
export function sheetState(now: Record<MacPermission, PermissionStatus>, askedScreen: boolean, appName: string): SheetState {
  return { statuses: now, reopenNeeded: askedScreen, appName };
}

function pageUrl(query: Record<string, string>): string {
  const { port, authToken } = reloadLAXConfig();
  return `http://127.0.0.1:${port}/mac-permissions.html?${new URLSearchParams({ token: authToken, ...query })}`;
}

function windowOptions(size: { width: number; height: number }) {
  return {
    ...size, show: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
    title: "Permissions", backgroundColor: "#f5f5f7",
    webPreferences: { preload: join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  };
}

function push(): void {
  const state = sheetState(statuses(), askedForScreen, app.getName());
  if (helperKind && state.statuses[helperKind] === "granted") closeHelper();
  for (const win of [sheet, helper]) {
    if (win && !win.isDestroyed()) win.webContents.send("mac-permissions:state", state);
  }
}

function closeHelper(): void {
  if (helper && !helper.isDestroyed()) helper.destroy();
  helper = null;
  helperKind = null;
}

/** The drag panel, under the middle of the screen where System Settings opens. */
function openHelper(kind: MacPermission): void {
  closeHelper();
  const area = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    ...windowOptions(HELPER_SIZE), frame: false, alwaysOnTop: true, skipTaskbar: true,
    ...(process.platform === "darwin" ? { type: "panel" } : {}),
    x: Math.round(area.x + (area.width - HELPER_SIZE.width) / 2), y: Math.round(area.y + area.height - HELPER_SIZE.height - 48),
  });
  win.setAlwaysOnTop(true, "floating");
  void win.loadURL(pageUrl({ view: "drag", kind }));
  win.once("ready-to-show", () => { if (!win.isDestroyed()) win.showInactive(); });
  win.on("closed", () => { if (helper === win) { helper = null; helperKind = null; } });
  helper = win;
  helperKind = kind;
}

/** Allow on a card: ask, then open the pane (and the drag panel) for a grant
 *  macOS's own prompt did not give. */
export async function allowPermission(kind: MacPermission): Promise<void> {
  if (kind === "screen") askedForScreen = true;
  await askForPermission(kind);
  if (permissionStatus(kind) !== "granted") {
    openPermissionPane(kind);
    if (grantedByDragging(kind)) openHelper(kind);
  }
  push();
}

function stopPolling(): void {
  if (poll) clearInterval(poll);
  poll = null;
}

/** Show the sheet (or bring it forward). `then` runs when the user presses
 *  Continue with every grant given: Handler mode starts from there. */
export function openPermissionSheet(then?: () => void): void {
  afterSetup = then ?? null;
  if (sheet && !sheet.isDestroyed()) { sheet.show(); sheet.focus(); push(); return; }
  const win = new BrowserWindow({ ...windowOptions(SHEET_SIZE), center: true });
  void win.loadURL(pageUrl({ view: "sheet" }));
  win.once("ready-to-show", () => { if (!win.isDestroyed()) { win.show(); win.focus(); } });
  win.on("closed", () => {
    if (sheet !== win) return;
    sheet = null;
    stopPolling();
    closeHelper();
  });
  sheet = win;
  stopPolling();
  poll = setInterval(push, POLL_MS);
}

function fromSetup(e: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return [sheet, helper].some((win) => !!win && !win.isDestroyed() && e.sender === win.webContents);
}

let ipcWired = false;

/** The sheet's and the panel's requests (preload.ts `desktop.macPermissions`),
 *  answered only for those two windows; Settings may only open the sheet. */
export function wireMacPermissionIpc(): void {
  if (ipcWired) return;
  ipcWired = true;
  ipcMain.on("mac-permissions:open", (e) => {
    const main = getMainWindow();
    if (main && !main.isDestroyed() && e.sender === main.webContents) openPermissionSheet();
  });
  ipcMain.handle("mac-permissions:state", (e) => (fromSetup(e) ? sheetState(statuses(), askedForScreen, app.getName()) : null));
  ipcMain.handle("mac-permissions:allow", async (e, kind: unknown) => {
    if (fromSetup(e) && isMacPermission(kind)) await allowPermission(kind);
  });
  ipcMain.handle("mac-permissions:icon", async (e) => {
    const bundle = appBundlePath();
    if (!fromSetup(e) || !bundle) return null;
    return (await app.getFileIcon(bundle, { size: "large" }).catch(() => null))?.toDataURL() ?? null;
  });
  ipcMain.on("mac-permissions:drag", (e) => {
    const bundle = appBundlePath();
    if (!fromSetup(e) || !bundle) return;
    void app.getFileIcon(bundle, { size: "normal" }).then((icon) => e.sender.startDrag({ file: bundle, icon }), () => {});
  });
  ipcMain.on("mac-permissions:reopen", (e) => {
    if (!fromSetup(e)) return;
    app.relaunch();
    app.quit();
  });
  ipcMain.on("mac-permissions:continue", (e) => {
    if (!fromSetup(e)) return;
    const then = afterSetup;
    afterSetup = null;
    sheet?.close();
    then?.();
  });
}

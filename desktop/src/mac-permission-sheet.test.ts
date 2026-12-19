import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  windows: [] as Array<{ url: string; opts: Record<string, unknown>; destroyed: boolean; webContents: { send: (...a: unknown[]) => void; startDrag: (...a: unknown[]) => void } }>,
  status: {} as Record<string, string>,
  grantOnAsk: new Set<string>(),
  asked: [] as string[],
  panes: [] as string[],
  sent: [] as Array<[string, unknown]>,
  handlers: new Map<string, (...a: unknown[]) => unknown>(),
  relaunched: 0,
  mainContents: { id: "main" },
}));

vi.mock("electron", () => {
  class BrowserWindow {
    url = "";
    destroyed = false;
    webContents = { send: (ch: string, v: unknown) => mocks.sent.push([ch, v]), startDrag: () => {} };
    constructor(public opts: Record<string, unknown>) { mocks.windows.push(this as never); }
    loadURL(url: string) { this.url = url; return Promise.resolve(); }
    once() { return this; }
    on() { return this; }
    setAlwaysOnTop() {}
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    close() { this.destroyed = true; }
    show() {}
    focus() {}
  }
  const ipcMain = {
    on: (ch: string, fn: (...a: unknown[]) => unknown) => mocks.handlers.set(ch, fn),
    handle: (ch: string, fn: (...a: unknown[]) => unknown) => mocks.handlers.set(ch, fn),
  };
  return {
    BrowserWindow, ipcMain,
    app: { getName: () => "Local Agent X", relaunch: () => { mocks.relaunched++; }, quit: () => {}, getFileIcon: async () => ({ toDataURL: () => "data:x" }) },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
  };
});
vi.mock("./config", () => ({ reloadLAXConfig: () => ({ port: 7007, authToken: "tok" }) }));
vi.mock("./window", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: mocks.mainContents }) }));
vi.mock("./mac-permissions", () => ({
  MAC_PERMISSIONS: ["accessibility", "screen", "microphone"],
  isMacPermission: (v: unknown) => ["accessibility", "screen", "microphone"].includes(v as string),
  permissionStatus: (kind: string) => mocks.status[kind] ?? "denied",
  askForPermission: async (kind: string) => { mocks.asked.push(kind); if (mocks.grantOnAsk.has(kind)) mocks.status[kind] = "granted"; },
  openPermissionPane: (kind: string) => { mocks.panes.push(kind); return true; },
  grantedByDragging: (kind: string) => kind !== "microphone",
  appBundlePath: () => "/Applications/Local Agent X.app",
}));

import { allowPermission, openPermissionSheet, wireMacPermissionIpc } from "./mac-permission-sheet";

const sheetWindow = () => mocks.windows.find((w) => w.url.includes("view=sheet") && !w.destroyed)!;
const dragWindows = () => mocks.windows.filter((w) => w.url.includes("view=drag") && !w.destroyed);
const from = (win: { webContents: unknown }) => ({ sender: win.webContents });

beforeEach(() => {
  for (const w of mocks.windows) w.destroyed = true;
  mocks.windows = [];
  mocks.status = {};
  mocks.grantOnAsk = new Set();
  mocks.asked = [];
  mocks.panes = [];
  mocks.sent = [];
  mocks.relaunched = 0;
  wireMacPermissionIpc();
});

describe("macOS permission sheet", () => {
  it("opens the sheet page with the app's token", () => {
    openPermissionSheet();
    expect(sheetWindow().url).toBe("http://127.0.0.1:7007/mac-permissions.html?token=tok&view=sheet");
  });

  it("Allow for Accessibility asks, opens its pane and the drag panel below it", async () => {
    openPermissionSheet();
    await allowPermission("accessibility");
    expect(mocks.asked).toEqual(["accessibility"]);
    expect(mocks.panes).toEqual(["accessibility"]);
    expect(dragWindows().map((w) => w.url)).toEqual(["http://127.0.0.1:7007/mac-permissions.html?token=tok&view=drag&kind=accessibility"]);
  });

  it("a grant macOS's own prompt gave opens nothing more", async () => {
    openPermissionSheet();
    mocks.grantOnAsk.add("microphone");
    await allowPermission("microphone");
    expect(mocks.panes).toEqual([]);
    expect(dragWindows()).toHaveLength(0);
  });

  it("the drag panel closes as soon as its grant is in", async () => {
    openPermissionSheet();
    await allowPermission("screen");
    expect(dragWindows()).toHaveLength(1);
    mocks.status.screen = "granted";
    await allowPermission("microphone"); // any push re-reads the grants
    expect(dragWindows().filter((w) => w.url.includes("kind=screen"))).toHaveLength(0);
  });

  it("reports Quit & Reopen as needed once Screen Recording was asked for", async () => {
    openPermissionSheet();
    const state = () => mocks.handlers.get("mac-permissions:state")!(from(sheetWindow())) as { reopenNeeded: boolean };
    await allowPermission("screen");
    expect(state().reopenNeeded).toBe(true);
    mocks.handlers.get("mac-permissions:reopen")!(from(sheetWindow()));
    expect(mocks.relaunched).toBe(1);
  });

  it("answers only its own windows; Settings may only open it", async () => {
    const stranger = { sender: { id: "other page" } };
    expect(mocks.handlers.get("mac-permissions:state")!(stranger)).toBeNull();
    await mocks.handlers.get("mac-permissions:allow")!(stranger, "accessibility");
    expect(mocks.asked).toEqual([]);
    mocks.handlers.get("mac-permissions:open")!(stranger);
    expect(mocks.windows).toHaveLength(0);
    mocks.handlers.get("mac-permissions:open")!({ sender: mocks.mainContents });
    expect(sheetWindow()).toBeTruthy();
  });

  it("Continue closes the sheet and starts what was waiting on it", () => {
    const then = vi.fn();
    openPermissionSheet(then);
    mocks.handlers.get("mac-permissions:continue")!(from(sheetWindow()));
    expect(then).toHaveBeenCalledTimes(1);
    expect(mocks.windows.every((w) => w.destroyed)).toBe(true);
  });
});

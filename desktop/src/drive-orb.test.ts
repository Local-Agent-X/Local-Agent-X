// Handler mode on a Mac missing a grant opens the guided permission sheet in
// place of the orb, and starts once the sheet's Continue runs. The orb opens in
// the chat that is open in the main window.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  missing: [] as string[],
  sheetThen: null as null | (() => void),
  orbs: 0,
  hidden: 0,
  urls: [] as string[],
  openChat: async (): Promise<unknown> => "",
}));

vi.mock("electron", () => {
  class BrowserWindow {
    webContents = {};
    constructor() { mocks.orbs++; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection() {}
    setIgnoreMouseEvents() {}
    loadURL(url: string) { mocks.urls.push(url); return Promise.resolve(); }
    once() { return this; }
    on() { return this; }
    isDestroyed() { return false; }
    destroy() {}
  }
  return {
    BrowserWindow, ipcMain: { on: () => {} },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
  };
});
vi.mock("./config", () => ({ reloadLAXConfig: () => ({ port: 7007, authToken: "tok" }) }));
vi.mock("./window", () => ({ getMainWindow: () => ({ hide: () => { mocks.hidden++; }, isDestroyed: () => false, webContents: { executeJavaScript: (js: string) => (js.startsWith("typeof activeChat") ? mocks.openChat() : Promise.resolve()) } }), bringToFront: () => {} }));
vi.mock("./mac-permissions", () => ({ missingPermissions: () => mocks.missing }));
vi.mock("./mac-permission-sheet", () => ({ openPermissionSheet: (then: () => void) => { mocks.sheetThen = then; } }));

import { driveModeOn, enterDriveMode, exitDriveMode } from "./drive-orb";

beforeEach(() => {
  mocks.sheetThen = null;
  mocks.orbs = 0;
  mocks.hidden = 0;
  mocks.missing = [];
  mocks.urls = [];
  mocks.openChat = async () => "";
});
afterEach(() => { exitDriveMode(); vi.useRealTimers(); });

const orbChat = () => new URL(mocks.urls[0]).searchParams.get("session");

describe("Handler mode and the macOS grants", () => {
  it("opens the permission sheet instead of the orb while a grant is missing, and starts after it", async () => {
    mocks.missing = ["screen"];
    await enterDriveMode();
    expect(mocks.orbs).toBe(0);
    expect(mocks.hidden).toBe(0);
    expect(mocks.sheetThen).toBe(enterDriveMode);

    mocks.missing = [];
    mocks.sheetThen!();
    await vi.waitFor(() => expect(mocks.orbs).toBe(1));
    expect(mocks.hidden).toBe(1);
    expect(driveModeOn()).toBe(true);
  });
});

describe("the chat Handler mode opens in", () => {
  it.each(["drive-1797904081112", "chat-mxxzapuz-czkox"])("continues the open chat, %s, every time it is turned on", async (id) => {
    mocks.openChat = async () => id;
    await enterDriveMode();
    expect(orbChat()).toBe(id);
    exitDriveMode();
    mocks.urls = [];
    await enterDriveMode();
    expect(orbChat()).toBe(id);
  });

  it("starts a chat of its own when none is open", async () => {
    await enterDriveMode();
    expect(orbChat()).toMatch(/^drive-\d+$/);
  });

  it("starts a chat of its own when the page does not answer", async () => {
    vi.useFakeTimers();
    mocks.openChat = () => new Promise(() => {});
    const entered = enterDriveMode();
    await vi.advanceTimersByTimeAsync(2000);
    await entered;
    expect(orbChat()).toMatch(/^drive-\d+$/);
  });

  it("opens one orb when the hotkey is pressed twice before the page answers", async () => {
    let answer: (id: string) => void = () => {};
    mocks.openChat = () => new Promise((resolve) => { answer = resolve; });
    const first = enterDriveMode();
    const second = enterDriveMode();
    answer("chat-1");
    await Promise.all([first, second]);
    expect(mocks.orbs).toBe(1);
  });
});

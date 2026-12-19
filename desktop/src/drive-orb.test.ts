// Handler mode on a Mac missing a grant opens the guided permission sheet in
// place of the orb, and starts once the sheet's Continue runs.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  missing: [] as string[],
  sheetThen: null as null | (() => void),
  orbs: 0,
  hidden: 0,
}));

vi.mock("electron", () => {
  class BrowserWindow {
    webContents = {};
    constructor() { mocks.orbs++; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection() {}
    setIgnoreMouseEvents() {}
    loadURL() { return Promise.resolve(); }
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
vi.mock("./window", () => ({ getMainWindow: () => ({ hide: () => { mocks.hidden++; }, isDestroyed: () => false }), bringToFront: () => {} }));
vi.mock("./mac-permissions", () => ({ missingPermissions: () => mocks.missing }));
vi.mock("./mac-permission-sheet", () => ({ openPermissionSheet: (then: () => void) => { mocks.sheetThen = then; } }));

import { driveModeOn, enterDriveMode } from "./drive-orb";

beforeEach(() => {
  mocks.sheetThen = null;
  mocks.orbs = 0;
  mocks.hidden = 0;
});

describe("Handler mode and the macOS grants", () => {
  it("opens the permission sheet instead of the orb while a grant is missing, and starts after it", () => {
    mocks.missing = ["screen"];
    enterDriveMode();
    expect(mocks.orbs).toBe(0);
    expect(mocks.hidden).toBe(0);
    expect(mocks.sheetThen).toBe(enterDriveMode);

    mocks.missing = [];
    mocks.sheetThen!();
    expect(mocks.orbs).toBe(1);
    expect(mocks.hidden).toBe(1);
    expect(driveModeOn()).toBe(true);
  });
});

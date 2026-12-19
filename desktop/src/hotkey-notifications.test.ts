// Windows refuses a global shortcut another app holds by returning false from
// globalShortcut.register, not by throwing. Drive mode's first hotkey was the
// Claude app's quick-chat shortcut: Agent X logged it as registered and the
// key opened the other app. A refused shortcut is reported, and named in a toast.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  held: new Set<string>(),
  registered: [] as string[],
  toasts: [] as Array<{ title: string; body: string }>,
}));

vi.mock("electron", () => {
  class Notification {
    static isSupported() { return true; }
    constructor(private readonly o: { title: string; body: string }) {}
    on() { return this; }
    show() { mocks.toasts.push({ title: this.o.title, body: this.o.body }); }
  }
  return {
    globalShortcut: {
      register: (accelerator: string) => {
        if (accelerator === "Not+A+Key") throw new Error("bad accelerator");
        if (mocks.held.has(accelerator)) return false;
        mocks.registered.push(accelerator);
        return true;
      },
    },
    Notification,
    nativeImage: { createFromPath: () => undefined },
  };
});
vi.mock("./config", () => ({ ICON_PATH: "missing.png" }));
vi.mock("./notification-sound", () => ({ takeOverToastSound: () => false }));
vi.mock("./settings", () => ({ getSetting: () => "CommandOrControl+Shift+Space" }));
vi.mock("./server-process", () => ({ panicAbortServer: () => {} }));
vi.mock("./control-glow", () => ({ setControlGlow: () => {} }));
vi.mock("./window", () => ({ bringToFront: () => {} }));
vi.mock("./mac-permission-sheet", () => ({ wireMacPermissionIpc: () => {} }));
vi.mock("./drive-orb", () => ({
  DRIVE_HOTKEY: "CommandOrControl+Alt+H",
  toggleDriveMode: () => {},
  wireDriveOrbIpc: () => {},
}));

import { claimShortcut, registerGlobalHotkeys } from "./hotkey-notifications";

afterEach(() => { vi.restoreAllMocks(); });

beforeEach(() => {
  mocks.held.clear();
  mocks.registered.length = 0;
  mocks.toasts.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("claiming a global shortcut", () => {
  it("is true when the OS gives it", () => {
    expect(claimShortcut("Test", "CommandOrControl+Alt+F9", () => {})).toBe(true);
  });

  it("is false, and never logged as registered, when another app holds it", () => {
    mocks.held.add("CommandOrControl+Alt+Space");
    expect(claimShortcut("Drive mode", "CommandOrControl+Alt+Space", () => {})).toBe(false);
    expect(vi.mocked(console.log).mock.calls.flat().join(" ")).not.toContain("registered");
  });

  it("is false for a combination that is not a shortcut", () => {
    expect(claimShortcut("Test", "Not+A+Key", () => {})).toBe(false);
  });
});

describe("the app's hotkeys", () => {
  it("claims show/hide, the panic stop and drive mode, with no toast when all are free", () => {
    registerGlobalHotkeys(() => {});
    expect(mocks.registered).toEqual(["CommandOrControl+Shift+Space", "CommandOrControl+Shift+\\", "CommandOrControl+Alt+H"]);
    expect(mocks.toasts).toEqual([]);
  });

  it("names every taken one in a single toast, and still claims the rest", () => {
    mocks.held.add("CommandOrControl+Alt+H");
    mocks.held.add("CommandOrControl+Shift+\\");
    registerGlobalHotkeys(() => {});
    expect(mocks.registered).toEqual(["CommandOrControl+Shift+Space"]);
    expect(mocks.toasts).toHaveLength(1);
    expect(mocks.toasts[0].body).toContain("Ctrl+Alt+H (Handler mode)");
    expect(mocks.toasts[0].body).toContain("Ctrl+Shift+\\ (Panic stop)");
  });
});

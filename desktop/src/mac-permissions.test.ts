import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  trusted: false,
  media: { screen: "denied", microphone: "granted" } as Record<string, string>,
  opened: [] as string[],
  asked: [] as string[],
}));

vi.mock("electron", () => ({
  app: { getPath: () => "/Applications/Local Agent X.app/Contents/MacOS/Local Agent X" },
  shell: { openExternal: async (url: string) => { mocks.opened.push(url); } },
  systemPreferences: {
    isTrustedAccessibilityClient: (prompt: boolean) => { if (prompt) mocks.asked.push("accessibility"); return mocks.trusted; },
    getMediaAccessStatus: (kind: string) => mocks.media[kind],
    askForMediaAccess: async (kind: string) => { mocks.asked.push(kind); return true; },
  },
  desktopCapturer: { getSources: async () => { mocks.asked.push("screen"); return []; } },
}));

import { appBundlePath, askForPermission, grantedByDragging, isMacPermission, missingPermissions, openPermissionPane, permissionStatus } from "./mac-permissions";

beforeEach(() => {
  mocks.trusted = false;
  mocks.media = { screen: "denied", microphone: "granted" };
  mocks.opened = [];
  mocks.asked = [];
});

describe("macOS permissions", () => {
  it("reads each grant on a Mac, and none is asked for elsewhere", () => {
    expect(permissionStatus("accessibility", "darwin")).toBe("denied");
    mocks.trusted = true;
    expect(permissionStatus("accessibility", "darwin")).toBe("granted");
    expect(permissionStatus("screen", "darwin")).toBe("denied");
    expect(permissionStatus("microphone", "darwin")).toBe("granted");
    expect(permissionStatus("screen", "win32")).toBe("unsupported");
  });

  it("lists the grants still missing on a Mac only", () => {
    expect(missingPermissions("darwin")).toEqual(["accessibility", "screen"]);
    expect(missingPermissions("win32")).toEqual([]);
    expect(missingPermissions("linux")).toEqual([]);
  });

  it("opens each System Settings pane, and Windows' microphone page", () => {
    expect(openPermissionPane("screen", "darwin")).toBe(true);
    expect(openPermissionPane("accessibility", "darwin")).toBe(true);
    expect(openPermissionPane("microphone", "win32")).toBe(true);
    expect(openPermissionPane("screen", "win32")).toBe(false);
    expect(mocks.opened).toEqual([
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      "ms-settings:privacy-microphone",
    ]);
  });

  it("finds the .app bundle to drag, and none in a dev run", () => {
    expect(appBundlePath()).toBe("/Applications/Local Agent X.app");
    expect(appBundlePath("/Users/me/repo/desktop/node_modules/electron/dist/Electron")).toBeNull();
  });

  it("asks each grant the way macOS allows", async () => {
    await askForPermission("accessibility");
    await askForPermission("screen");
    await askForPermission("microphone");
    expect(mocks.asked).toEqual(["accessibility", "screen", "microphone"]);
    expect(dragged()).toEqual(["accessibility", "screen"]);
  });

  it("knows its kinds", () => {
    expect(isMacPermission("screen")).toBe(true);
    expect(isMacPermission("camera")).toBe(false);
    expect(isMacPermission(undefined)).toBe(false);
  });
});

function dragged(): string[] {
  return (["accessibility", "screen", "microphone"] as const).filter(grantedByDragging);
}

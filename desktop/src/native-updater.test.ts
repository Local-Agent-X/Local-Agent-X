import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown) => unknown>();
  const mainWebContents = { send: vi.fn() };
  return { handlers, mainWebContents };
});

vi.mock("electron", () => ({
  app: { isPackaged: false, getVersion: () => "0.5.3" },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
  },
}));

vi.mock("electron-updater", () => ({
  autoUpdater: new EventEmitter(),
}));

vi.mock("./window", () => ({
  getMainWindow: () => ({
    isDestroyed: () => false,
    webContents: mocks.mainWebContents,
  }),
}));

// The module reads the project root at load; never the real ~/.lax config here.
vi.mock("./config", () => ({ getProjectRoot: () => null }));

vi.mock("./server-process", () => ({
  setQuitting: vi.fn(),
  stopServer: vi.fn(),
}));

import {
  createNativeUpdater,
  LINUX_NOT_APPIMAGE_REASON,
  nativeUpdateSupport,
  setupNativeUpdaterIPC,
  type NativeUpdaterState,
  type UpdaterDriver,
} from "./native-updater";
import { LINUX_INSTALL_DOCS_URL, LINUX_REINSTALL_COMMAND } from "./contract/linux-install";

class FakeUpdater extends EventEmitter implements UpdaterDriver {
  autoDownload = false;
  autoInstallOnAppQuit = true;
  logger: unknown;
  checkForUpdates = vi.fn(async () => undefined);
  quitAndInstall = vi.fn();
}

function createHarness(overrides?: { packaged?: boolean; platform?: NodeJS.Platform; appImage?: string; sourceCheckout?: boolean }) {
  const updater = new FakeUpdater();
  const states: NativeUpdaterState[] = [];
  const prepareToQuit = vi.fn(async () => undefined);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const adapter = createNativeUpdater({
    updater,
    packaged: overrides?.packaged ?? true,
    platform: overrides?.platform ?? "darwin",
    appImage: overrides?.appImage,
    sourceCheckout: overrides?.sourceCheckout,
    currentVersion: "1.0.0",
    broadcast: (state) => states.push(state),
    prepareToQuit,
    log,
  });
  return { adapter, updater, states, prepareToQuit, log };
}

describe("native updater adapter", () => {
  it("is inert for loose and unsupported installations", async () => {
    for (const options of [
      { packaged: false, platform: "darwin" as NodeJS.Platform },
      { packaged: true, platform: "linux" as NodeJS.Platform },
    ]) {
      const { adapter, updater } = createHarness(options);
      adapter.initialize();
      expect(adapter.getState().phase).toBe("unavailable");
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
      expect(await adapter.install()).toBe(false);
    }
  });

  it("updates a packaged Linux app only when it runs as an AppImage", async () => {
    const appImage = createHarness({ platform: "linux", appImage: "/home/u/Apps/Local-Agent-X.AppImage" });
    expect(appImage.adapter.getState()).toEqual({ phase: "idle", currentVersion: "1.0.0" });
    appImage.adapter.initialize();
    await vi.waitFor(() => expect(appImage.updater.checkForUpdates).toHaveBeenCalledOnce());

    for (const options of [
      { platform: "linux" as NodeJS.Platform },
      { platform: "linux" as NodeJS.Platform, appImage: "" },
    ]) {
      const { adapter, updater } = createHarness(options);
      adapter.initialize();
      expect(adapter.getState().phase).toBe("unavailable");
      expect(adapter.getState().reason).toBe(LINUX_NOT_APPIMAGE_REASON);
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
      expect((await adapter.check()).phase).toBe("unavailable");
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
    }

    // An AppImage run from a source build is still a source build, and
    // Settings says nothing about it: there is nothing for the user to do.
    const loose = createHarness({ packaged: false, platform: "linux", appImage: "/tmp/x.AppImage" });
    loose.adapter.initialize();
    expect(loose.adapter.getState()).toEqual({ phase: "unavailable", currentVersion: "1.0.0" });
    expect(loose.log.info).toHaveBeenCalledWith("[native-updater] unavailable:", expect.stringMatching(/source build/));
    expect(loose.updater.checkForUpdates).not.toHaveBeenCalled();
  });

  // A packaged app over a git checkout runs the checkout's desktop/dist; its own
  // version never moves (a local build reads 0.5.13) while the feed numbers
  // every build of main, so it offered an "update" on every launch (2026-12-03).
  it("never checks or downloads when the app runs a git checkout, on any platform", async () => {
    for (const platform of ["win32", "darwin", "linux"] as NodeJS.Platform[]) {
      const { adapter, updater, log } = createHarness({ platform, appImage: "/a.AppImage", sourceCheckout: true });
      adapter.initialize();
      expect(adapter.getState()).toEqual({ phase: "unavailable", currentVersion: "1.0.0" });
      expect((await adapter.check()).phase).toBe("unavailable");
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
      expect(await adapter.install()).toBe(false);
      expect(log.info).toHaveBeenCalledWith("[native-updater] unavailable:", expect.stringMatching(/git checkout/));
    }
    // An installed copy that is not a checkout still updates itself.
    const installed = createHarness({ platform: "win32", sourceCheckout: false });
    installed.adapter.initialize();
    await vi.waitFor(() => expect(installed.updater.checkForUpdates).toHaveBeenCalledOnce());
  });

  it("shows a reason only to a Linux install that is not an AppImage, the one the user can act on", () => {
    expect(nativeUpdateSupport({ packaged: true, platform: "darwin" })).toEqual({ supported: true });
    expect(nativeUpdateSupport({ packaged: true, platform: "win32" })).toEqual({ supported: true });
    expect(nativeUpdateSupport({ packaged: true, platform: "linux", appImage: "/a.AppImage" })).toEqual({ supported: true });
    for (const platform of ["win32", "darwin", "linux"] as NodeJS.Platform[]) {
      const source = nativeUpdateSupport({ packaged: false, platform });
      expect(source).toMatchObject({ supported: false, logReason: expect.stringMatching(/source build/) });
      expect(source.reason).toBeUndefined();
    }
    const freebsd = nativeUpdateSupport({ packaged: true, platform: "freebsd" });
    expect(freebsd).toMatchObject({ supported: false, logReason: expect.stringMatching(/freebsd/) });
    expect(freebsd.reason).toBeUndefined();
    expect(nativeUpdateSupport({ packaged: true, platform: "linux" }))
      .toEqual({ supported: false, reason: LINUX_NOT_APPIMAGE_REASON, logReason: LINUX_NOT_APPIMAGE_REASON });
  });

  it("sends a Linux install it cannot update to the same place the server's download link does", () => {
    // The server's stableInstallerUrl("linux", "x64") is LINUX_INSTALL_DOCS_URL
    // (src/update-service.test.ts); both come from the one contract file.
    expect(LINUX_NOT_APPIMAGE_REASON).toContain(`run ${LINUX_REINSTALL_COMMAND} again`);
    expect(LINUX_NOT_APPIMAGE_REASON).toContain(LINUX_INSTALL_DOCS_URL);
    expect(LINUX_NOT_APPIMAGE_REASON).not.toMatch(/\.AppImage\b|download/i);
  });

  it("automatically checks and downloads without auto-installing", async () => {
    const { adapter, updater, states } = createHarness();
    adapter.initialize();
    adapter.initialize();
    await vi.waitFor(() => expect(updater.checkForUpdates).toHaveBeenCalledOnce());
    expect(updater.autoDownload).toBe(true);
    expect(updater.autoInstallOnAppQuit).toBe(false);

    updater.emit("update-available", { version: "1.1.0" });
    updater.emit("download-progress", { percent: 42, transferred: 420, total: 1000 });
    updater.emit("update-downloaded", { version: "1.1.0" });

    expect(states.map((state) => state.phase)).toEqual([
      "checking", "available", "downloading", "ready",
    ]);
    expect(adapter.getState()).toMatchObject({
      phase: "ready",
      availableVersion: "1.1.0",
      percent: 100,
      transferredBytes: 420,
      totalBytes: 1000,
    });
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it("awaits server shutdown before explicit installation", async () => {
    const { adapter, updater, prepareToQuit } = createHarness();
    adapter.initialize();
    updater.emit("update-downloaded", { version: "1.1.0" });

    await expect(adapter.install()).resolves.toBe(true);
    expect(prepareToQuit).toHaveBeenCalledOnce();
    expect(updater.quitAndInstall).toHaveBeenCalledWith(false, true);
    expect(prepareToQuit.mock.invocationCallOrder[0])
      .toBeLessThan(updater.quitAndInstall.mock.invocationCallOrder[0]);
  });

  it("reports sanitized errors without exposing update URLs", async () => {
    const { adapter, updater } = createHarness();
    updater.checkForUpdates.mockRejectedValueOnce(
      new Error("GET https://updates.example/latest.yml?token=secret failed"),
    );
    adapter.initialize();
    await vi.waitFor(() => expect(adapter.getState().phase).toBe("error"));
    expect(adapter.getState().error).not.toContain("updates.example");
    expect(adapter.getState().error).not.toContain("secret");
  });
});

describe("native updater IPC trust boundary", () => {
  beforeEach(() => mocks.handlers.clear());

  it("rejects calls from any renderer other than the live main window", async () => {
    setupNativeUpdaterIPC();
    const getState = mocks.handlers.get("native-updater-get-state");
    const check = mocks.handlers.get("native-updater-check");
    const install = mocks.handlers.get("native-updater-install");
    expect(getState).toBeDefined();
    expect(await getState?.({ sender: {} })).toBeNull();
    expect(await check?.({ sender: {} })).toBeNull();
    expect(await install?.({ sender: {} })).toBe(false);
  });
});

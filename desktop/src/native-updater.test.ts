import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown) => unknown>();
  const mainWebContents = { send: vi.fn() };
  const app = { isPackaged: false, getVersion: () => "0.5.3" };
  const server = { setQuitting: vi.fn(), stopServer: vi.fn(async () => undefined), restartServer: vi.fn() };
  return { handlers, mainWebContents, app, server, loadURL: vi.fn(async () => undefined) };
});

vi.mock("electron", () => ({
  app: mocks.app,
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
    loadURL: mocks.loadURL,
  }),
}));

// The module reads the project root at load; never the real ~/.lax config here.
vi.mock("./config", () => ({ getProjectRoot: () => null }));

vi.mock("./server-process", () => mocks.server);

// Writes the installer's record of the installed version on a packaged Linux app.
vi.mock("./linux-installed-version", () => ({ recordLinuxInstalledVersion: vi.fn() }));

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
    resumeAfterFailedInstall: vi.fn(async () => undefined),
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

// electron-updater 6.6.2 reports most install failures through its "error"
// event and returns normally from quitAndInstall, with the app still open and
// its server already stopped. These run the module as the app wires it.
describe("an install that fails", () => {
  const updater = new FakeUpdater();
  /** The quitting flag and the server, as the calls made so far leave them. */
  let quitting = false;
  let serverUp = true;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("APPIMAGE", "/home/u/Apps/Local-Agent-X.AppImage"); // a Linux run of these tests
    mocks.handlers.clear();
    mocks.app.isPackaged = true;
    quitting = false;
    serverUp = true;
    mocks.server.setQuitting.mockImplementation((value: boolean) => { quitting = value; });
    mocks.server.stopServer.mockImplementation(async () => { serverUp = false; });
    mocks.server.restartServer.mockImplementation(async () => {
      serverUp = true;
      return { ready: true, cfg: { port: 4321, authToken: "tok" } };
    });
    updater.quitAndInstall.mockReset();
    const { autoUpdater } = await import("electron-updater");
    (autoUpdater as unknown as EventEmitter).removeAllListeners();
    updater.removeAllListeners();
    Object.assign(autoUpdater, {
      checkForUpdates: updater.checkForUpdates,
      quitAndInstall: updater.quitAndInstall,
      on: updater.on.bind(updater),
    });
    const native = await import("./native-updater");
    native.setupNativeUpdaterIPC();
    native.initializeNativeUpdater();
    updater.emit("update-downloaded", { version: "1.1.0" });
  });

  afterEach(() => {
    mocks.app.isPackaged = false;
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  const call = (channel: string) => mocks.handlers.get(channel)!({ sender: mocks.mainWebContents });
  const install = () => call("native-updater-install");
  const lastStateSent = () => mocks.mainWebContents.send.mock.calls.at(-1);

  async function expectRecovered(message: string): Promise<void> {
    await vi.waitFor(() => expect(mocks.loadURL).toHaveBeenCalledOnce());
    expect(quitting).toBe(false);
    expect(serverUp).toBe(true);
    expect(mocks.server.restartServer).toHaveBeenCalledOnce();
    // The flag goes first: a server exit while it is set is taken for a quit.
    expect(mocks.server.setQuitting.mock.invocationCallOrder.at(-1)!)
      .toBeLessThan(mocks.server.restartServer.mock.invocationCallOrder[0]);
    expect(mocks.loadURL).toHaveBeenCalledWith("http://127.0.0.1:4321/?token=tok");
    expect(lastStateSent()).toEqual(["native-updater-state", expect.objectContaining({ phase: "error", error: message })]);
    expect(await call("native-updater-get-state")).toMatchObject({ phase: "error", error: message });

    // Retry finds the downloaded update again, and it can be installed.
    updater.quitAndInstall.mockReset();
    updater.emit("update-downloaded", { version: "1.1.0" });
    expect(await install()).toBe(true);
    expect(updater.quitAndInstall).toHaveBeenCalledOnce();
    expect(quitting).toBe(true);
    expect(serverUp).toBe(false);
  }

  it("brings the server back when the updater reports the error after quitAndInstall returned", async () => {
    expect(await install()).toBe(true);
    expect(serverUp).toBe(false);
    updater.emit("error", new Error("Squirrel could not open the update"));
    await expectRecovered("Squirrel could not open the update");
  });

  it("brings the server back, and says it did not start, when the error comes during quitAndInstall", async () => {
    updater.quitAndInstall.mockImplementation(() => { updater.emit("error", new Error("No valid update available")); });
    expect(await install()).toBe(false);
    await expectRecovered("No valid update available");
  });

  it("brings the server back when quitAndInstall throws", async () => {
    updater.quitAndInstall.mockImplementation(() => { throw new Error("spawn failed"); });
    expect(await install()).toBe(false);
    await expectRecovered("spawn failed");
  });

  it("recovers once for two errors in a row", async () => {
    await install();
    updater.emit("error", new Error("first"));
    updater.emit("error", new Error("second"));
    await expectRecovered("second");
  });

  it("holds a second install until the first one's server restart is over", async () => {
    let finish!: () => void;
    mocks.server.restartServer.mockImplementation(() => new Promise((resolve) => {
      finish = () => { serverUp = true; resolve({ ready: true, cfg: { port: 4321, authToken: "tok" } }); };
    }));
    await install();
    updater.emit("error", new Error("first"));
    updater.emit("update-downloaded", { version: "1.1.0" });
    const second = install();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(updater.quitAndInstall).toHaveBeenCalledOnce();
    finish();
    expect(await second).toBe(true);
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(2);
    expect(serverUp).toBe(false);
    expect(quitting).toBe(true);
  });

  it("logs a server that does not come back, and leaves the page's error up", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.server.restartServer.mockResolvedValue({ ready: false, cfg: { port: 4321, authToken: "tok" } });
    await install();
    updater.emit("error", new Error("first"));
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(
      expect.stringContaining("could not resume"), "the server did not come back"));
    expect(mocks.loadURL).not.toHaveBeenCalled();
    expect(quitting).toBe(false);
    logged.mockRestore();
  });

  it("leaves the server stopped while an install goes ahead, however long it takes", async () => {
    vi.useFakeTimers();
    expect(await install()).toBe(true);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(mocks.server.restartServer).not.toHaveBeenCalled();
    expect(quitting).toBe(true);
    expect(serverUp).toBe(false);
  });

  it("does not check for updates during an install, whose failure would read as the install's", async () => {
    await install();
    updater.checkForUpdates.mockClear();
    expect(await call("native-updater-check")).toMatchObject({ phase: "ready" });
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
  });

  // The download finishing makes the update ready whatever a second check is
  // doing, so that check could fail once the installer had been handed off to.
  it("does not take a check asked for during the download for the install failing", async () => {
    updater.emit("update-available", { version: "1.1.0" });
    updater.emit("download-progress", { percent: 42 });
    let failCheck: (() => void) | undefined;
    updater.checkForUpdates.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      failCheck = () => {
        const error = new Error("Cannot check for updates: offline");
        updater.emit("error", error);
        reject(error);
      };
    }));
    const checked = call("native-updater-check");
    updater.emit("update-downloaded", { version: "1.1.0" });
    expect(await install()).toBe(true);
    failCheck?.();
    await checked;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.server.restartServer).not.toHaveBeenCalled();
    expect(quitting).toBe(true);
    expect(serverUp).toBe(false);
  });

  it("answers a check during the download with how the download stands", async () => {
    updater.checkForUpdates.mockClear();
    updater.emit("update-available", { version: "1.1.0" });
    expect(await call("native-updater-check")).toMatchObject({ phase: "available", availableVersion: "1.1.0" });
    updater.emit("download-progress", { percent: 42 });
    expect(await call("native-updater-check")).toMatchObject({ phase: "downloading", percent: 42 });
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
  });

  it("refuses an install while a check made with the update ready is still out", async () => {
    let finishCheck!: () => void;
    updater.checkForUpdates.mockImplementationOnce(() => new Promise((resolve) => { finishCheck = () => resolve(undefined); }));
    const checked = call("native-updater-check");
    expect(await install()).toBe(false);
    updater.emit("update-available", { version: "1.1.0" });
    expect(await install()).toBe(false);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(mocks.server.stopServer).not.toHaveBeenCalled();
    finishCheck();
    await checked;
    updater.emit("update-downloaded", { version: "1.1.0" });
    expect(await install()).toBe(true);
  });

  it("only reports an error when no install is under way", async () => {
    updater.emit("error", new Error("download failed"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lastStateSent()).toEqual(["native-updater-state", expect.objectContaining({ phase: "error", error: "download failed" })]);
    expect(mocks.server.restartServer).not.toHaveBeenCalled();
    expect(mocks.server.setQuitting).not.toHaveBeenCalled();
    expect(mocks.loadURL).not.toHaveBeenCalled();
  });
});

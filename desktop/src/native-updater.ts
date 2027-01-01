import { app, ipcMain, type IpcMainInvokeEvent } from "electron";
import { autoUpdater } from "electron-updater";

import { getProjectRoot } from "./config";
import { LINUX_INSTALL_DOCS_URL, LINUX_REINSTALL_COMMAND } from "./contract/linux-install";
import { currentGitHead } from "./dist-freshness";
import { recordLinuxInstalledVersion } from "./linux-installed-version";
import { restartServer, setQuitting, stopServer } from "./server-process";
import { getMainWindow } from "./window";

export type NativeUpdaterPhase =
  | "unavailable"
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "error";

export interface NativeUpdaterState {
  phase: NativeUpdaterPhase;
  currentVersion: string;
  availableVersion?: string;
  percent?: number;
  transferredBytes?: number;
  totalBytes?: number;
  error?: string;
  /** Why the app cannot update itself, while the phase is "unavailable". */
  reason?: string;
}

interface UpdateInfo {
  version: string;
}

interface DownloadProgress {
  percent?: number;
  transferred?: number;
  total?: number;
}

export interface UpdaterDriver {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  logger: unknown;
  on(event: "checking-for-update", listener: () => void): unknown;
  on(event: "update-available" | "update-not-available" | "update-downloaded", listener: (info: UpdateInfo) => void): unknown;
  on(event: "download-progress", listener: (progress: DownloadProgress) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

interface NativeUpdaterDependencies {
  updater: UpdaterDriver;
  packaged: boolean;
  /** The project this app runs is a git checkout. The packaged app is then
   *  only a loader (loader.ts) for that checkout's desktop/dist, which updates
   *  with the checkout. */
  sourceCheckout?: boolean;
  platform: NodeJS.Platform;
  /** The running AppImage file (the APPIMAGE variable its runtime sets), if this is one. */
  appImage?: string;
  currentVersion: string;
  broadcast: (state: NativeUpdaterState) => void;
  prepareToQuit: () => Promise<void>;
  /** Undo prepareToQuit: the install did not happen and the app stays open. */
  resumeAfterFailedInstall: () => Promise<void>;
  log: Pick<Console, "info" | "warn" | "error">;
}

export interface NativeUpdaterAdapter {
  initialize(): void;
  getState(): NativeUpdaterState;
  check(): Promise<NativeUpdaterState>;
  install(): Promise<boolean>;
}

function safeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/https?:\/\/[^\s]+/gi, "the update service")
    .replace(/([?&](?:token|key|signature|authorization)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?\S+/gi, "$1[redacted]")
    .replace(/((?:access[_-]?token|api[_-]?key)\s*[:=]\s*)\S+/gi, "$1[redacted]")
    .slice(0, 240);
}

export interface NativeUpdateSupport {
  supported: boolean;
  /** Shown in Settings while unavailable, only when it tells the user
   *  something they can do. */
  reason?: string;
  /** For the log, always, when unavailable. */
  logReason?: string;
}

export const LINUX_NOT_APPIMAGE_REASON = "This Linux install is not an AppImage, so the desktop app cannot update itself. "
  + `To update it, run ${LINUX_REINSTALL_COMMAND} again in the Local Agent X folder (${LINUX_INSTALL_DOCS_URL}).`;

/** Whether this install can replace its own desktop app, and if not, why. */
export function nativeUpdateSupport(
  install: Pick<NativeUpdaterDependencies, "packaged" | "platform" | "appImage" | "sourceCheckout">,
): NativeUpdateSupport {
  // A source build updates with its source; nothing for Settings to say.
  if (!install.packaged) return { supported: false, logReason: "this desktop app runs from a source build" };
  // So does a packaged app over a git checkout: its code is the checkout's.
  // Its own version is whatever it was built as (a local build reads 0.5.13)
  // and the feed numbers every build of main, so it found an "update" on
  // every launch and downloaded a 200 MB installer that changes no code it
  // runs (2026-12-03). A newer Electron runtime is still offered: the
  // server's update check compares it (nativeUpdateRequired).
  if (install.sourceCheckout) {
    return { supported: false, logReason: "this desktop app runs a git checkout, which updates its code; the server's update check offers a newer Electron runtime" };
  }
  if (install.platform === "darwin" || install.platform === "win32") return { supported: true };
  if (install.platform === "linux") {
    // electron-updater replaces the AppImage file APPIMAGE names. Any other
    // Linux install (an unpacked folder, a distribution package) has no file
    // it may replace.
    if (install.appImage) return { supported: true };
    return { supported: false, reason: LINUX_NOT_APPIMAGE_REASON, logReason: LINUX_NOT_APPIMAGE_REASON };
  }
  return { supported: false, logReason: `no desktop updater on ${install.platform}` };
}

export function createNativeUpdater(deps: NativeUpdaterDependencies): NativeUpdaterAdapter {
  const { supported, reason, logReason } = nativeUpdateSupport(deps);
  let initialized = false;
  let installing = false;
  /** quitAndInstall has been called, so an updater error is the install's. */
  let handedToInstaller = false;
  let resuming: Promise<void> = Promise.resolve();
  let state: NativeUpdaterState = {
    phase: supported ? "idle" : "unavailable",
    currentVersion: deps.currentVersion,
    ...(reason ? { reason } : {}),
  };

  const updateState = (patch: Partial<NativeUpdaterState>): void => {
    state = { ...state, ...patch };
    deps.broadcast({ ...state });
  };

  // Only ever run on a failure electron-updater reports, never on a timer: a
  // server started under a real installer holds open the files it replaces, and
  // on macOS the wait for Squirrel to take the update has no fixed length.
  const resumeAfterFailure = (): void => {
    if (!installing) return;
    installing = false;
    handedToInstaller = false;
    resuming = deps.resumeAfterFailedInstall().catch((error: unknown) => {
      deps.log.error("[native-updater] could not resume after a failed install:", safeError(error));
    });
  };

  const check = async (): Promise<NativeUpdaterState> => {
    // No check may be out when install() hands off: its failure would read as
    // the install's. The download finishing makes the phase "ready" whatever a
    // check is doing, so none starts during a download; one started from
    // "ready" leaves that phase, and install() needs it.
    const downloading = state.phase === "available" || state.phase === "downloading";
    if (!supported || installing || downloading) return { ...state };
    updateState({ phase: "checking", error: undefined });
    try {
      await deps.updater.checkForUpdates();
    } catch (error) {
      const message = safeError(error);
      deps.log.error("[native-updater] update check failed:", message);
      updateState({ phase: "error", error: message });
    }
    return { ...state };
  };

  const initialize = (): void => {
    if (initialized) return;
    initialized = true;
    if (!supported) {
      deps.log.info("[native-updater] unavailable:", logReason);
      return;
    }
    deps.updater.autoDownload = true;
    deps.updater.autoInstallOnAppQuit = false;
    deps.updater.logger = {
      info: (message: unknown) => deps.log.info("[native-updater]", safeError(message)),
      warn: (message: unknown) => deps.log.warn("[native-updater]", safeError(message)),
      error: (message: unknown) => deps.log.error("[native-updater]", safeError(message)),
      debug: (message: unknown) => deps.log.info("[native-updater]", safeError(message)),
    };
    deps.updater.on("checking-for-update", () => updateState({ phase: "checking", error: undefined }));
    deps.updater.on("update-available", (info) => {
      updateState({ phase: "available", availableVersion: info.version });
    });
    deps.updater.on("update-not-available", () => {
      updateState({ phase: "idle", availableVersion: undefined, percent: undefined });
    });
    deps.updater.on("download-progress", (progress) => {
      updateState({
        phase: "downloading",
        percent: progress.percent,
        transferredBytes: progress.transferred,
        totalBytes: progress.total,
      });
    });
    deps.updater.on("update-downloaded", (info) => {
      updateState({ phase: "ready", availableVersion: info.version, percent: 100 });
    });
    deps.updater.on("error", (error) => {
      const message = safeError(error);
      deps.log.error("[native-updater] updater error:", message);
      updateState({ phase: "error", error: message });
      if (handedToInstaller) resumeAfterFailure();
    });
    void check();
  };

  const install = async (): Promise<boolean> => {
    if (!supported || state.phase !== "ready" || installing) return false;
    installing = true;
    try {
      // A server still starting after the last failed install would come up
      // under this one.
      await resuming;
      await deps.prepareToQuit();
      handedToInstaller = true;
      deps.updater.quitAndInstall(false, true);
      // electron-updater reports most failures through "error", some of them
      // during the call above, and returns normally.
      return installing;
    } catch (error) {
      const message = safeError(error);
      deps.log.error("[native-updater] install failed:", message);
      updateState({ phase: "error", error: message });
      resumeAfterFailure();
      return false;
    }
  };

  return { initialize, getState: () => ({ ...state }), check, install };
}

const projectRoot = getProjectRoot();
const adapter = createNativeUpdater({
  updater: autoUpdater,
  packaged: app.isPackaged,
  sourceCheckout: projectRoot !== null && currentGitHead(projectRoot) !== null,
  platform: process.platform,
  appImage: process.env.APPIMAGE,
  currentVersion: app.getVersion(),
  broadcast: (state) => {
    const window = getMainWindow();
    if (window && !window.isDestroyed()) window.webContents.send("native-updater-state", state);
  },
  prepareToQuit: async () => {
    setQuitting(true);
    await stopServer();
  },
  resumeAfterFailedInstall: async () => {
    setQuitting(false);
    const { ready, cfg } = await restartServer();
    if (!ready) throw new Error("the server did not come back");
    // As after any server restart. The page asks for the updater's state as it
    // loads, so it still says the update failed.
    await getMainWindow()?.loadURL(`http://127.0.0.1:${cfg.port}/?token=${cfg.authToken}`);
  },
  log: console,
});

export function initializeNativeUpdater(): void {
  // Linux: a relaunched AppImage, after updating itself, tells the installer
  // which version is now installed (linux-installed-version.ts).
  recordLinuxInstalledVersion({ platform: process.platform, packaged: app.isPackaged, appImage: process.env.APPIMAGE, version: app.getVersion() });
  adapter.initialize();
}

/** Installs the shell update if one is downloaded; the installer starts the app
 *  again. False when there is none, and the caller restarts the app itself. */
export async function installReadyShellUpdate(): Promise<boolean> {
  if (adapter.getState().phase !== "ready") return false;
  await adapter.install();
  // Also when it failed: the updater has brought the server back and says so.
  return true;
}

let ipcRegistered = false;

function trusted(event: IpcMainInvokeEvent): boolean {
  const window = getMainWindow();
  return !!window && !window.isDestroyed() && event.sender === window.webContents;
}

export function setupNativeUpdaterIPC(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  ipcMain.handle("native-updater-get-state", (event) =>
    trusted(event) ? adapter.getState() : null);
  ipcMain.handle("native-updater-check", (event) =>
    trusted(event) ? adapter.check() : null);
  ipcMain.handle("native-updater-install", (event) =>
    trusted(event) ? adapter.install() : false);
}

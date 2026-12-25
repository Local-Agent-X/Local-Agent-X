// The main BrowserWindow: creation, splash→app handoff, content zoom, and the
// window-level handlers. Owns mainWindow state. Child windows (the account
// window and /files/ pages) live in app-windows.ts.
//
// macOS: titleBarStyle "hiddenInset" hides the visual title bar but keeps
// a native drag region (the top ~28px) so the window stays draggable and
// the traffic-light buttons sit inside our content area. With plain
// "hidden" the user has no way to move the window short of toggling
// fullscreen.
// Windows/Linux: keep the JS-injected branded titlebar (the did-finish-
// load handler below) and use titleBarOverlay for the min/max/X buttons.

import { app, BrowserWindow, Menu, MenuItem } from "electron";
import { join } from "path";
import { ICON_PATH, getLAXConfig, reloadLAXConfig } from "./config";
import { bgForTheme, overlayForTheme } from "./theme";
import { getSetting, setSetting } from "./settings";
import { buildSplashDataUrl } from "./splash";
import { isServerRunning, isQuittingFlag } from "./server-process";
import { handleWindowOpen, isAppShellUrl, openAccountWindow } from "./app-windows";
import { startNativeViewLog } from "./native-view-log";
import { bootProgress } from "./boot-progress";

// The in-app account popup lives in app-windows.ts; re-exported so main.ts's
// existing import path is unchanged. (/apps/<id> links open in the system
// browser via handleWindowOpen — see app-windows.ts.)
export { openAccountWindow };

let mainWindow: BrowserWindow | null = null;

// ── Content zoom on the overlay-titlebar platforms (Windows/Linux) ──────────
//
// The native window-control overlay (titleBarOverlay) is sized in DEVICE
// pixels and does NOT scale when the page is content-zoomed — but the CSS that
// reserves room for it (body.platform-win { margin-top: 32px; height: calc(
// 100vh - 32px) }) DOES scale with zoom. So zooming drifted the two apart and
// pushed app content under the chrome with no way to scroll to it. We own zoom
// here — stepped + clamped — and resize the overlay by the SAME factor so the
// native controls and the CSS titlebar stay locked together at any zoom. macOS
// uses hiddenInset (no overlay) and the native menu's zoom roles, left as-is.
const BASE_TITLEBAR_PX = 32;
const ZOOM_MIN = 0.7;
const ZOOM_MAX = 1.6;
const ZOOM_STEP = 0.1;
const usesOverlayTitlebar = process.platform !== "darwin";

// Last tint the renderer reported for the main window (its sampled computed
// --surface, via report-chrome-tint). Once set, it is the ONLY color source
// for the overlay: zoom steps and theme re-applies reuse it instead of
// re-deriving from overlayForTheme's hardcoded hex — which used to stomp the
// renderer's tint back to #ffffff on every such sync. overlayForTheme remains
// the first-frame fallback only, before the renderer has reported.
let mainChromeTint: { color: string; symbolColor: string } | null = null;

export function setMainChromeTint(color: string, symbolColor: string): void {
  mainChromeTint = { color, symbolColor };
}

/** Resize the native window-control overlay to match the zoomed CSS titlebar. */
function syncTitleBarToZoom(win: BrowserWindow, factor: number): void {
  if (!usesOverlayTitlebar) return;
  try {
    win.setTitleBarOverlay({
      ...(mainChromeTint ?? overlayForTheme(getSetting("theme"))),
      height: Math.max(1, Math.round(BASE_TITLEBAR_PX * factor)),
    });
  } catch { /* window has no overlay / is gone — nothing to sync */ }
}

/** Apply a clamped content-zoom factor and keep the overlay aligned with it. */
function setMainZoom(win: BrowserWindow, factor: number): void {
  const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, factor));
  win.webContents.setZoomFactor(clamped);
  syncTitleBarToZoom(win, clamped);
}

/** Step the main window's content zoom through the SAME clamped, overlay-aware
 *  path as the Ctrl +/-/0 shortcuts. The Windows in-window menu routes here (via
 *  ipc → preload) instead of doing its own document.body.style.zoom, so the two
 *  can't compound past ZOOM_MAX or drift the native window-control overlay. */
export function stepMainZoom(dir: "in" | "out" | "reset"): void {
  if (!mainWindow) return;
  if (dir === "reset") { setMainZoom(mainWindow, 1); return; }
  const z = mainWindow.webContents.getZoomFactor();
  setMainZoom(mainWindow, z + (dir === "in" ? ZOOM_STEP : -ZOOM_STEP));
}

/**
 * Re-apply the main window's titlebar overlay (theme colours + a height that
 * matches the CURRENT zoom). Used by the theme-change handler so flipping theme
 * while zoomed doesn't reset the overlay to its base height and re-open the
 * desync this whole block exists to prevent.
 */
export function reapplyMainTitleBarOverlay(): void {
  if (mainWindow && usesOverlayTitlebar) {
    syncTitleBarToZoom(mainWindow, mainWindow.webContents.getZoomFactor());
  }
}

// Traffic-light padding for macOS lives in public/css/app.css under the
// `body.platform-darwin` selector (set by preload.ts). Earlier attempt
// injected from here via webContents.insertCSS on did-finish-load, but
// the sheet sometimes didn't land — DevTools showed zero injected
// stylesheets after the boot. CSS shipped with the page is deterministic.

// True once the splash has handed off to the real app URL. Stays false
// for the entire time we're on the spinner / recovery screen. main.ts
// reads it via isStuckOnSplash() so a second launch can detect that
// the existing instance never made it past boot and yield to us.
let navigatedToApp = false;
let bootStartedAt = 0;

export function getMainWindow(): BrowserWindow | null { return mainWindow; }

/**
 * True when the splash has been on screen longer than `gracePeriodMs`
 * without the real app loading. Used by main.ts to decide whether a
 * concurrent shortcut click should yield (we're stuck) or focus (we're
 * just booting normally).
 */
export function isStuckOnSplash(gracePeriodMs: number): boolean {
  if (navigatedToApp) return false;
  if (bootStartedAt === 0) return false;
  // A boot step that reports progress and is still moving (boot-progress.ts)
  // is slow, not stuck: taking over from it killed an update undo mid-restore.
  if (bootProgress.advancing(Date.now())) return false;
  return Date.now() - bootStartedAt > gracePeriodMs;
}

/** The splash is up and the app has not loaded yet. */
export function isOnSplash(): boolean {
  return bootStartedAt !== 0 && !navigatedToApp;
}

export function createWindow(): void {
  const bounds = getSetting("windowBounds");
  const laxConfig = getLAXConfig();

  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    minWidth: 600,
    minHeight: 400,
    icon: ICON_PATH,
    title: "",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    titleBarOverlay: process.platform === "darwin" ? undefined : overlayForTheme(getSetting("theme")),
    backgroundColor: bgForTheme(getSetting("theme")),
    // Windows/Linux carry a hidden accelerator-only menu (app-menu.ts) so the
    // in-window titlebar's shortcuts (Ctrl+R, Ctrl+Shift+A/I, …) actually bind.
    // autoHideMenuBar keeps that menu bar invisible — only the custom titlebar
    // shows — while its accelerators stay live. Harmless on macOS (native menu).
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  // Start maximized (filling the screen) unless the user last left it
  // un-maximized. Done while the window is still hidden (show: false), so it
  // paints maximized on first show with no small→large flash. windowBounds is
  // left as the restore size — the resize handler below only writes it when
  // NOT maximized, so un-maximizing snaps back to the last chosen box.
  if (getSetting("windowMaximized")) mainWindow.maximize();

  // NOTE: don't build the tokenized URL from laxConfig here — on a fresh
  // install the config file doesn't exist yet, so laxConfig.authToken is "".
  // Build it fresh from disk every time we need it (pollAndNavigate, the
  // did-fail-load retry). Using a stale empty-token URL captured at window
  // creation was the root cause of "every request 401 after a fresh install".
  const buildAppUrl = (): string => {
    const fresh = reloadLAXConfig();
    return `http://127.0.0.1:${fresh.port}/?token=${fresh.authToken}`;
  };
  const serverOrigin = `http://127.0.0.1:${laxConfig.port}`;

  // Show the branded splash IMMEDIATELY so the user sees something the
  // moment the window appears. Poll /api/health in the background and
  // navigate to the real app the moment it answers. Replaces the previous
  // "blank window for 30+ seconds while the server boots" failure mode.
  mainWindow.loadURL(buildSplashDataUrl(getSetting("theme")));

  navigatedToApp = false;
  bootStartedAt = Date.now();
  const HEALTH_POLL_DELAY_MS = 500;

  // Poll until the server answers, however long that takes. Reconcile runs
  // BEFORE startServer (main.ts), so a slow/large build legitimately delays
  // the server by minutes; the previous fixed 120s deadline abandoned the
  // poll and froze the splash forever when the server came up after it. The
  // build is now bounded (reconcile.ts runStep timeout) so the server always
  // starts eventually, and main.ts arms a recovery watchdog so a genuinely
  // dead boot still surfaces a Repair button — this just keeps watching so a
  // late-but-healthy server always loads.
  const pollAndNavigate = async (): Promise<void> => {
    while (!navigatedToApp) {
      if (mainWindow == null || mainWindow.isDestroyed()) return;
      if (await isServerRunning()) {
        navigatedToApp = true;
        // Re-read config here (server has just written it, possibly for the
        // first time on a fresh install) so the tokenized URL reflects the
        // real authToken instead of the "" placeholder loaded earlier.
        mainWindow.loadURL(buildAppUrl());
        return;
      }
      await new Promise((r) => setTimeout(r, HEALTH_POLL_DELAY_MS));
    }
  };
  pollAndNavigate();

  // Belt-and-suspenders: did-fail-load retry. If the real-app loadURL
  // ever fails (server hiccup mid-session, sleep/wake, restart), retry
  // up to 90s instead of leaving the renderer on chrome-error. Only the
  // window's own document counts: a frame inside the shell that fails (a pinned
  // app whose folder is gone answers 404 with X-Frame-Options: DENY) leaves the
  // shell standing, and reloading it would blank the window and drop the route.
  // The 90s are per spell of failures: a spell ends when the shell loads or when
  // the window gives up, and the next failure starts a new one.
  const LOAD_RETRY_DEADLINE_MS = 90_000;
  const LOAD_RETRY_DELAY_MS = 1_000;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryStartedAt = 0;
  // Chromium's error page also ends in did-finish-load, with getURL() still
  // answering the address that failed. Only a document that really arrived gets
  // did-navigate, so that is what tells the shell from the error page.
  let onErrorPage = false;
  const cancelRetry = (): void => {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  mainWindow.webContents.on("did-fail-load", (_e, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    onErrorPage = true;
    if (validatedURL && !validatedURL.startsWith(serverOrigin)) return;
    if (retryTimer) return;
    if (retryStartedAt === 0) retryStartedAt = Date.now();
    if (Date.now() - retryStartedAt > LOAD_RETRY_DEADLINE_MS) {
      console.error(`[desktop] Gave up loading ${serverOrigin} after ${LOAD_RETRY_DEADLINE_MS}ms — server not responding`);
      retryStartedAt = 0;
      return;
    }
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      mainWindow?.loadURL(buildAppUrl());
    }, LOAD_RETRY_DELAY_MS);
  });
  mainWindow.webContents.on("did-navigate", () => { onErrorPage = false; });

  // The in-window titlebar (Windows/Linux) ships in app.html, gated by the
  // platform-win body class the preload sets before first paint — no runtime
  // injection. macOS uses the native top-of-screen menu (app-menu.ts).
  mainWindow.webContents.on("did-finish-load", () => {
    const currentUrl = mainWindow?.webContents.getURL() ?? "";
    if (!onErrorPage && isAppShellUrl(currentUrl)) {
      cancelRetry();
      retryStartedAt = 0;
    }
    if (!currentUrl.startsWith(serverOrigin)) return;
    // Electron persists zoom per-origin, so one accidental Ctrl+- otherwise
    // sticks across every future boot. Pin each app load back to 100% (and
    // re-base the overlay height); the user can still zoom within a session.
    if (mainWindow) setMainZoom(mainWindow, 1);
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  // This window carries the preload bridge, so it only ever shows the app
  // shell. Anything else a navigation would load here (a dropped file or link,
  // a link without target=_blank, an agent page, an external site) is
  // cancelled and routed as window.open is: documents to their native app,
  // /files/ pages to a window without the bridge, the rest to the browser.
  mainWindow.webContents.on("will-navigate", (e, navUrl) => {
    if (isAppShellUrl(navUrl)) return;
    e.preventDefault();
    handleWindowOpen(navUrl);
  });

  // Disable Ctrl+R / Ctrl+Shift+R / F5 (causes port/localStorage issues), and on
  // Windows/Linux own content-zoom so the overlay stays aligned (see setMainZoom).
  mainWindow.webContents.on("before-input-event", (_e, input) => {
    // F5 = raw hard-refresh with no safe handler → still blocked (re-fetches the
    // app URL and dies if the server port rotated). Ctrl+R is NO LONGER swallowed
    // here: app-menu.ts binds it to a SAFE reload (re-navigate the live tokenized
    // URL) so the shortcut works without the port/localStorage breakage. Blocking
    // it here would preventDefault before that accelerator ever fires.
    if (input.key === "F5") {
      _e.preventDefault();
      return;
    }
    if (usesOverlayTitlebar && input.type === "keyDown" && (input.control || input.meta) && mainWindow) {
      const k = input.key;
      const z = mainWindow.webContents.getZoomFactor();
      if (k === "=" || k === "+") { _e.preventDefault(); setMainZoom(mainWindow, z + ZOOM_STEP); }
      else if (k === "-" || k === "_") { _e.preventDefault(); setMainZoom(mainWindow, z - ZOOM_STEP); }
      else if (k === "0") { _e.preventDefault(); setMainZoom(mainWindow, 1); }
    }
  });

  // Ctrl+mouse-wheel zoom (Windows/Linux): clamp it and re-align the overlay.
  if (usesOverlayTitlebar) {
    mainWindow.webContents.on("zoom-changed", () => {
      if (!mainWindow) return;
      const cur = mainWindow.webContents.getZoomFactor();
      const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, cur));
      if (clamped !== cur) mainWindow.webContents.setZoomFactor(clamped);
      syncTitleBarToZoom(mainWindow, clamped);
    });
  }

  // Right-click context menu. Electron's spellcheck: true gives the red
  // underline for free, but the menu (suggestions, Add to Dictionary,
  // cut/copy/paste/select-all) has to be built manually.
  mainWindow.webContents.on("context-menu", (_event, params) => {
    if (!mainWindow) return;
    const menu = new Menu();

    if (params.misspelledWord) {
      if (params.dictionarySuggestions.length > 0) {
        for (const suggestion of params.dictionarySuggestions) {
          menu.append(new MenuItem({
            label: suggestion,
            click: () => mainWindow?.webContents.replaceMisspelling(suggestion),
          }));
        }
      } else {
        menu.append(new MenuItem({ label: "No suggestions", enabled: false }));
      }
      menu.append(new MenuItem({
        label: "Add to Dictionary",
        click: () => mainWindow?.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
      }));
      menu.append(new MenuItem({ type: "separator" }));
    }

    const { canCut, canCopy, canPaste, canSelectAll } = params.editFlags;
    if (canCut)       menu.append(new MenuItem({ role: "cut" }));
    if (canCopy)      menu.append(new MenuItem({ role: "copy" }));
    if (canPaste)     menu.append(new MenuItem({ role: "paste" }));
    if (canSelectAll) menu.append(new MenuItem({ role: "selectAll" }));

    if (menu.items.length > 0) {
      menu.popup({ window: mainWindow });
    }
  });

  mainWindow.on("resize", () => {
    if (mainWindow && !mainWindow.isMaximized()) {
      const [width, height] = mainWindow.getSize();
      setSetting("windowBounds", { width, height });
    }
  });

  // Remember the maximize state so the next launch opens the same way. Paired
  // with the resize handler above: while maximized, windowBounds keeps the
  // last un-maximized box as the restore size.
  mainWindow.on("maximize", () => setSetting("windowMaximized", true));
  mainWindow.on("unmaximize", () => setSetting("windowMaximized", false));

  mainWindow.on("close", (e) => {
    if (!isQuittingFlag() && getSetting("closeToTray")) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on("closed", () => {
    cancelRetry();
    mainWindow = null;
  });
  startNativeViewLog(mainWindow);

  mainWindow.webContents.setWindowOpenHandler(({ url: openUrl }) => handleWindowOpen(openUrl));
}

export function showWindow(): void {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }
}

/**
 * Bring LAX to the front from outside it (a toast click): restore a minimized
 * window, show a hidden one, and take focus. Windows refuses focus to an app
 * in the background and only flashes its button, so the window is put on top
 * for the moment it takes focus.
 */
export function bringToFront(): void {
  if (!mainWindow) { createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (process.platform === "win32") {
    mainWindow.setAlwaysOnTop(true);
    mainWindow.focus();
    mainWindow.setAlwaysOnTop(false);
  } else {
    app.focus({ steal: true });
    mainWindow.focus();
  }
}

/** LAX is the window the user is looking at: shown, not minimized, focused. */
export function mainWindowInFront(): boolean {
  return !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused();
}

export function toggleWindow(): void {
  if (mainWindow?.isVisible() && mainWindow?.isFocused()) {
    mainWindow.hide();
  } else {
    showWindow();
  }
}

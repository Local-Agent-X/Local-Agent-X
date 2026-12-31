/**
 * Preload — exposes a safe bridge from the renderer (web UI) to the
 * Electron main process. The web UI can call these via window.desktop.
 */

import { contextBridge, ipcRenderer, webUtils } from "electron";

// Platform body-class — set as early as possible so renderer CSS can
// condition window-chrome layout without waiting for IPC. macOS gets
// `platform-darwin` (native traffic-light spacing); Windows/Linux get
// `platform-win`, which shows the in-window titlebar shipped in app.html
// and reserves the 32px top strip for the OS min/max/close overlay.
// Previous attempt used main.webContents.insertCSS at did-finish-load,
// which silently no-op'd in some boot orderings (verified via DevTools:
// document.styleSheets had zero injected sheets). Setting the class from
// the preload's DOMContentLoaded listener is deterministic — the class
// is on <body> before any layout pass, so the bar can't disappear on a
// later client-side re-render the way the old injected version did.
{
  const platformClass = process.platform === "darwin" ? "platform-darwin" : "platform-win";
  // preload runs in a renderer context with DOM available, but the
  // desktop tsconfig doesn't include the DOM lib (it's mostly a
  // Node/Electron-main project). Cast through globalThis to access
  // document without dragging the whole DOM lib in.
  const doc = (globalThis as unknown as { document: {
    readyState: string;
    body: { classList: { add: (c: string) => void } };
    addEventListener: (ev: string, cb: () => void, opts?: { once?: boolean }) => void;
  } }).document;
  const apply = () => {
    try { doc.body.classList.add(platformClass); } catch {}
  };
  if (doc.readyState === "loading") {
    doc.addEventListener("DOMContentLoaded", apply, { once: true });
  } else {
    apply();
  }
}

// The user's notification sound, played here because the main process has no
// audio (notification-sound.ts). A long file is cut off after a few seconds,
// and a new toast's sound replaces one still playing. The channel name is
// PLAY_SOUND_CHANNEL there: a sandboxed preload cannot import it.
{
  type Player = { play(): Promise<void>; pause(): void; onended: (() => void) | null };
  const AudioCtor = (globalThis as unknown as { Audio: new (src: string) => Player }).Audio;
  const MAX_PLAY_MS = 8_000;
  let stopCurrent: (() => void) | null = null;
  ipcRenderer.on("play-notification-sound", (_e, sound: { data: Uint8Array; mime: string }) => {
    stopCurrent?.();
    const url = URL.createObjectURL(new Blob([sound.data], { type: sound.mime }));
    const audio = new AudioCtor(url);
    const stop = () => {
      clearTimeout(timer);
      audio.pause();
      URL.revokeObjectURL(url);
      if (stopCurrent === stop) stopCurrent = null;
    };
    const timer = setTimeout(stop, MAX_PLAY_MS);
    stopCurrent = stop;
    audio.onended = stop;
    audio.play().catch(stop);
  });
}

contextBridge.exposeInMainWorld("desktop", {
  // Where a file the user picked or dropped is on this computer, so a chat
  // attachment is handed to the agent by path instead of copied ("" for data
  // that has no file behind it, such as a paste).
  pathForFile: (file: File) => webUtils.getPathForFile(file),

  // Drive mode's orb window (drive-orb.ts): close it and bring Agent X back,
  // and let clicks through the window except over the orb, pill and bubble.
  driveOrb: {
    exit: () => ipcRenderer.send("drive-orb:exit"),
    mouseThrough: (through: boolean) => ipcRenderer.send("drive-orb:mouse-through", through === true),
  },

  // Server
  getServerStatus: () => ipcRenderer.invoke("get-server-status"),
  restartServer: () => ipcRenderer.invoke("restart-server"),

  // Settings
  getSettings: () => ipcRenderer.invoke("get-settings"),
  setSetting: (key: string, value: unknown) => ipcRenderer.invoke("set-setting", key, value),

  // Notifications
  // chatId: the chat the toast is about. Clicking the toast opens it
  // (onFocusChat fires with { sessionId }).
  showNotification: (title: string, body: string, chatId?: string) =>
    ipcRenderer.invoke("show-notification", title, body, chatId),
  onFocusChat: (cb: (target: { sessionId: string }) => void) => {
    ipcRenderer.on("focus-chat", (_e, target) => cb(target));
  },
  // The sound a toast makes (notification-sound.ts): "system", "none",
  // "custom" (the user's own, up to 10, one at random) or "theme" (the sounds
  // of the theme that is on). choose opens the file picker to add sounds,
  // remove takes one out by name, test shows a toast. The skin layer reports
  // the theme that is on with theme(), and plays one of its sounds when
  // onPlayThemeSound's callback is called with its index (PLAY_THEME_SOUND_CHANNEL).
  notificationSound: {
    get: () => ipcRenderer.invoke("notification-sound-get"),
    set: (choice: "system" | "none" | "custom" | "theme") => ipcRenderer.invoke("notification-sound-set", choice),
    choose: () => ipcRenderer.invoke("notification-sound-choose"),
    remove: (name: string) => ipcRenderer.invoke("notification-sound-remove", name),
    test: () => ipcRenderer.invoke("notification-sound-test"),
    theme: (info: { name: string; sounds: number }) => ipcRenderer.invoke("notification-sound-theme", info),
    onPlayThemeSound: (cb: (index: number) => void) => {
      const handler = (_e: unknown, msg: { index: number }) => cb(msg.index);
      ipcRenderer.on("play-theme-sound", handler);
      return () => { ipcRenderer.removeListener("play-theme-sound", handler); };
    },
  },

  // A chat's approval card, reported so main can reach the user wherever
  // they are (approval-presence.ts): a toast when LAX is behind, the phone
  // when nobody is at the computer. onFocusApproval fires when the user
  // clicks that toast: show them the card.
  approvalPending: (card: { approvalId: string; sessionId: string; context: string; toolName: string; expiresAt?: number }) =>
    ipcRenderer.invoke("approval-pending", card),
  approvalSettled: (approvalId: string) => ipcRenderer.invoke("approval-settled", approvalId),
  onFocusApproval: (cb: (target: { approvalId: string; sessionId: string }) => void) => {
    ipcRenderer.on("focus-approval", (_e, target) => cb(target));
  },

  // macOS-only TCC prompt trigger. Renderer awaits this before getUserMedia
  // so the OS dialog actually appears the first time mic/camera is used —
  // without it, hardened-runtime Electron silently denies. Returns true on
  // non-macOS (TCC isn't a thing).
  requestMediaAccess: (mediaType: "microphone" | "camera"): Promise<boolean> =>
    ipcRenderer.invoke("request-media-access", mediaType),

  // System Permissions card (Settings → Security). openPrivacyPane deep-links to
  // the exact OS pane; checkPermission reports current grant status so the card
  // can show a live dot. macOS-only; checkPermission returns "unsupported" else.
  openPrivacyPane: (pane: "accessibility" | "screen" | "microphone"): Promise<boolean> =>
    ipcRenderer.invoke("open-privacy-pane", pane),
  checkPermission: (kind: "accessibility" | "screen" | "microphone"): Promise<string> =>
    ipcRenderer.invoke("check-permission", kind),

  // The guided macOS permission sheet and its drag panel
  // (mac-permission-sheet.ts). `open` is Settings'; the rest answer only those
  // two windows.
  macPermissions: {
    open: () => ipcRenderer.send("mac-permissions:open"),
    state: () => ipcRenderer.invoke("mac-permissions:state"),
    allow: (kind: "accessibility" | "screen" | "microphone") => ipcRenderer.invoke("mac-permissions:allow", kind),
    icon: (): Promise<string | null> => ipcRenderer.invoke("mac-permissions:icon"),
    drag: () => ipcRenderer.send("mac-permissions:drag"),
    reopen: () => ipcRenderer.send("mac-permissions:reopen"),
    continue: () => ipcRenderer.send("mac-permissions:continue"),
    onState: (cb: (state: unknown) => void) => { ipcRenderer.on("mac-permissions:state", (_e, state) => cb(state)); },
  },

  // Native OS speech recognition — drop-in replacement for the broken
  // webkitSpeechRecognition path in Electron. The renderer treats this
  // like an event stream:
  //   nativeSpeech.available()              → boolean (helper binary present)
  //   nativeSpeech.start() / .stop()        → control the recognition session
  //   nativeSpeech.onEvent(cb)              → "result" + "error" + "auth" events
  nativeSpeech: {
    available: (): Promise<boolean> => ipcRenderer.invoke("native-speech-available"),
    start: (): Promise<void> => ipcRenderer.invoke("native-speech-start"),
    stop: (): Promise<void> => ipcRenderer.invoke("native-speech-stop"),
    onEvent: (cb: (event: unknown) => void) => {
      ipcRenderer.on("native-speech-event", (_e, ev) => cb(ev));
    },
  },

  // Window
  toggleWindow: () => ipcRenderer.invoke("toggle-window"),
  toggleDevTools: () => ipcRenderer.invoke("toggle-devtools"),
  // Content zoom for the in-window titlebar menu — routes to window.ts's
  // clamped, overlay-aware zoom (same path as Ctrl +/-/0) so the menu can't
  // compound with the keyboard zoom or push content under the chrome.
  contentZoom: (dir: "in" | "out" | "reset") => ipcRenderer.invoke("content-zoom", dir),
  toggleFullScreen: () => ipcRenderer.invoke("toggle-fullscreen"),
  quit: () => ipcRenderer.invoke("quit-app"),
  relaunchApp: () => ipcRenderer.invoke("relaunch-app"),
  nativeUpdater: {
    getState: () => ipcRenderer.invoke("native-updater-get-state"),
    check: () => ipcRenderer.invoke("native-updater-check"),
    install: () => ipcRenderer.invoke("native-updater-install"),
    onState: (cb: (state: unknown) => void) => {
      ipcRenderer.on("native-updater-state", (_event, state) => cb(state));
    },
  },

  // In-window titlebar (Windows/Linux). The bar is HTML so it can't use
  // Electron menu roles directly — these route Edit actions and About
  // through main, matching what the native macOS menu does via roles.
  editCommand: (role: "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll") =>
    ipcRenderer.invoke("titlebar-edit", role),
  showAbout: () => ipcRenderer.invoke("show-about"),

  // Open the tokenized LAX URL in the user's default browser (escape hatch
  // for Web Speech API, sharing with another tool on the same box, etc.)
  // and copy that same URL to clipboard. Both read live from config so
  // they survive a server port rotation.
  openInBrowser: () => ipcRenderer.invoke("open-in-browser"),
  copyAppUrl: () => ipcRenderer.invoke("copy-app-url"),

  // File operations. A path is `workspace/<path>` or a full path; the main
  // process decides what it may open or show (open-workspace-file.ts).
  openFile: (path: string) => ipcRenderer.invoke("open-file", path),
  revealFile: (path: string) => ipcRenderer.invoke("reveal-file", path),
  // Copy the picture under a point of this page (copy-image.ts).
  copyImageAt: (x: number, y: number): Promise<boolean> => ipcRenderer.invoke("copy-image-at", x, y),

  // Reveal the ~/.lax/uploads folder in the OS file manager.
  openUploadsFolder: () => ipcRenderer.invoke("open-uploads-folder"),

  // Native folder picker (Settings → Account → Server workspace). Resolves to the chosen
  // absolute path, or null if the user canceled.
  selectFolder: (opts?: { title?: string; defaultPath?: string }): Promise<string | null> =>
    ipcRenderer.invoke("select-folder", opts),

  // Native OK/Cancel confirm — for the restart-required prompt on a port /
  // workspace change. Resolves true when the user accepts.
  confirm: (opts: { message: string; detail?: string; okLabel?: string }): Promise<boolean> =>
    ipcRenderer.invoke("confirm", opts),

  // App-window chrome tinting. App pages call this with their detected
  // body background color and a contrasting symbol color; main repaints
  // the native titleBarOverlay so the OS button strip blends with the
  // app's content instead of clashing with LAX's theme.
  reportChromeTint: (color: string, symbolColor: string) =>
    ipcRenderer.invoke("report-chrome-tint", color, symbolColor),

  // In-app browser (right panel Browser tab). The page is a native
  // WebContentsView overlay drawn by main; the renderer reserves space,
  // reports the anchor rect (CSS px relative to the window content), and
  // toggles visibility. Nav-state pushes ("browser-nav-state") mirror the
  // real webContents back into the address bar.
  browser: {
    setBounds: (rect: { x: number; y: number; width: number; height: number }) =>
      ipcRenderer.invoke("browser-set-bounds", rect),
    setVisible: (visible: boolean) => ipcRenderer.invoke("browser-set-visible", visible),
    setChatOverlay: (payload: {
      bounds: { x: number; y: number; width: number; height: number };
      overlayUrl: string;
      sessionId: string | null;
      collapsed: boolean;
      latestOpen: boolean;
    } | null) => ipcRenderer.invoke("browser-set-chat-overlay", payload),
    onChatOverlayState: (cb: (state: {
      sessionId: string | null;
      collapsed: boolean;
      latestOpen: boolean;
    }) => void) => {
      ipcRenderer.on("browser-chat-overlay-state", (_e, state) => cb(state));
    },
    navigate: (url: string) => ipcRenderer.invoke("browser-navigate", url),
    // Only for an address the user submitted in the address bar: it may earn
    // "Proceed" past a bad certificate (browser-cert-proceed.ts).
    navigateTyped: (url: string) => ipcRenderer.invoke("browser-navigate", url, true),
    goBack: () => ipcRenderer.invoke("browser-go-back"),
    goForward: () => ipcRenderer.invoke("browser-go-forward"),
    reload: () => ipcRenderer.invoke("browser-reload"),
    // The load-error card's "Proceed anyway" past a certificate the user typed
    // the address for (browser-cert-proceed.ts decides who may).
    proceedPastCertificate: (viewId: string): Promise<boolean> => ipcRenderer.invoke("browser-cert-proceed", viewId),
    // The shown view's page as one document to edit by hand, when this computer
    // serves it (browser-freeze-page.ts); an error says why not.
    freezePage: (): Promise<{ html?: string; url?: string; title?: string; error?: string }> => ipcRenderer.invoke("browser-freeze-page"),
    // Stop the current view's in-flight load (the toolbar's ↻ flips to ✕ while
    // the selected view is loading; browser-tab.js routes the click here).
    stop: () => ipcRenderer.invoke("browser-stop"),
    getNavState: (): Promise<{
      viewId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean;
      loadError: { code: number; description: string; url: string; canProceed?: boolean } | null;
    }> => ipcRenderer.invoke("browser-get-nav-state"),
    onNavState: (cb: (state: {
      viewId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean;
      loadError: { code: number; description: string; url: string; canProceed?: boolean } | null;
    }) => void) => {
      ipcRenderer.on("browser-nav-state", (_e, state) => cb(state));
    },
    // The chat on screen changed: the pane, its current view and its tab list
    // are that chat's from here on (browser-chat-views.ts). Resolves the
    // nav-state of the view now showing, or null when the pane is not showing.
    bindChat: (sessionId: string | null): Promise<{
      viewId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean;
      loadError: { code: number; description: string; url: string; canProceed?: boolean } | null;
    } | null> => ipcRenderer.invoke("browser-bind-chat", sessionId),
    // A chat was deleted: its browser views are closed and forgotten.
    closeChat: (sessionId: string): Promise<void> => ipcRenderer.invoke("browser-close-chat", sessionId),
    // Multi-view switcher: enumerate the pool views of the chat on screen (its
    // home view and user tabs + its agent-driven views) and flip which one the
    // anchor drives/shows. switchView returns the switched-to view's nav-state.
    listViews: (): Promise<Array<{
      viewId: string; url: string; title: string; attached: boolean; agentDriven: boolean;
    }>> => ipcRenderer.invoke("browser-list-views"),
    switchView: (viewId: string): Promise<{
      viewId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean;
      loadError: { code: number; description: string; url: string; canProceed?: boolean } | null;
    } | null> => ipcRenderer.invoke("browser-switch-view", viewId),
    // Close a user tab (foreground / user-N / profile-*). Agent 🤖 views are
    // refused main-side (they're the agent's) — resolves false for those and
    // for unknown ids; true when the view was closed.
    closeView: (viewId: string): Promise<boolean> => ipcRenderer.invoke("browser-close-view", viewId),
    // New user tab: mint a fresh renderer-owned view on the currently selected
    // view's partition and drive it from the anchor. url omitted → about:blank.
    // Returns the new view's nav-state.
    newTab: (url?: string): Promise<{
      viewId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; loading: boolean;
      loadError: { code: number; description: string; url: string; canProceed?: boolean } | null;
    } | null> => ipcRenderer.invoke("browser-new-tab", url),
    // Downloads panel: user-routed downloads (openable) + read-only quarantined.
    listDownloads: (): Promise<{
      user: Array<{ id: string; filename: string; savePath: string; url: string; bytes: number; totalBytes: number; state: string; startedAt: number; doneAt?: number }>;
      quarantined: Array<{ id: string; filename: string; state: string; bytes: number; url: string }>;
    } | null> => ipcRenderer.invoke("browser-downloads-list"),
    openDownload: (id: string): Promise<boolean> => ipcRenderer.invoke("browser-download-open", id),
    revealDownload: (id: string): Promise<boolean> => ipcRenderer.invoke("browser-download-reveal", id),
    // Permission bar (browser-permission-bar.js): a request the pane blocked
    // quietly instead of opening a modal, tagged with its tab; allow grants
    // that one origin+permission for the tab's partition and reloads the tab.
    onPermissionBlocked: (cb: (notice: {
      viewId: string; origin: string; permission: string; text: string;
    }) => void) => {
      ipcRenderer.on("browser-permission-blocked", (_e, notice) => cb(notice));
    },
    allowPermission: (viewId: string, origin: string, permission: string): Promise<boolean> =>
      ipcRenderer.invoke("browser-permission-allow", viewId, origin, permission),
    // Pool-change poke: main sends "browser-views-changed" (no payload) when
    // views are created/closed or the attached view flips — re-list on it.
    onViewsChanged: (cb: () => void) => {
      ipcRenderer.on("browser-views-changed", () => cb());
    },
    // Find-in-page on the SELECTED view. Results arrive via the tagged
    // "browser-found-in-page" push (same idiom as browser-nav-state — results
    // are async events, possibly several per request). next/prev re-send the
    // query; main continues the session with findNext:true.
    findStart: (query: string) => ipcRenderer.invoke("browser-find-start", query),
    findNext: (query: string) => ipcRenderer.invoke("browser-find-next", query),
    findPrev: (query: string) => ipcRenderer.invoke("browser-find-prev", query),
    findStop: () => ipcRenderer.invoke("browser-find-stop"),
    onFoundInPage: (cb: (r: {
      viewId: string; matches: number; activeMatchOrdinal: number; finalUpdate: boolean;
    }) => void) => {
      ipcRenderer.on("browser-found-in-page", (_e, r) => cb(r));
    },
    // Pushed when the user presses Ctrl+F / Esc while focus is INSIDE the
    // page itself (the view's own before-input-event, browser-page-controls.ts).
    onFindHotkey: (cb: (info: { viewId: string }) => void) => {
      ipcRenderer.on("browser-find-hotkey", (_e, info) => cb(info));
    },
    onFindClosed: (cb: (info: { viewId: string }) => void) => {
      ipcRenderer.on("browser-find-closed", (_e, info) => cb(info));
    },
    // Per-VIEW zoom — the page's own webContents, distinct from contentZoom
    // above (which zooms the main WINDOW). Every applied change is mirrored
    // back via "browser-zoom-changed" so the renderer's session map stays true.
    setZoom: (factor: number) => ipcRenderer.invoke("browser-set-zoom", factor),
    getZoom: (): Promise<{ viewId: string; factor: number } | null> =>
      ipcRenderer.invoke("browser-get-zoom"),
    onZoomChanged: (cb: (info: { viewId: string; factor: number }) => void) => {
      ipcRenderer.on("browser-zoom-changed", (_e, info) => cb(info));
    },
    // Agent auto-surface: main sends "browser-agent-surfaced" (with the viewId)
    // when an agent opens a website while the user isn't watching a real page —
    // the renderer opens the panel + switches to the Browser tab so the user
    // sees the agent browsing without hunting for the tab.
    onAgentSurfaced: (cb: (info: { viewId: string }) => void) => {
      ipcRenderer.on("browser-agent-surfaced", (_e, info) => cb(info));
    },
  },

  // Android device mirror (Settings/testing panel canvas). Frames are pushed
  // from the server child's adb screencap poll (src/android/frame-stream.ts)
  // through main; there is no bounds/attach negotiation like `browser` above
  // because a canvas draw has no OS-level view to paint out of turn.
  android: {
    onFrame: (cb: (frame: { viewId: string; pngBase64: string }) => void) => {
      ipcRenderer.on("android-frame", (_e, frame) => cb(frame));
    },
  },

  // One shell per chat (terminal-pty.ts): every call names the chat it is for
  // ("" with no chat on screen), and output and exit come back tagged with it.
  // `folder` is where the chat's shell opens, when it is a real directory.
  terminal: {
    create: (cols: number, rows: number, chat?: string, folder?: string | null): Promise<void> =>
      ipcRenderer.invoke("terminal-create", cols, rows, chat, folder),
    write: (data: string, chat?: string): Promise<void> => ipcRenderer.invoke("terminal-write", data, chat),
    resize: (cols: number, rows: number, chat?: string): Promise<void> =>
      ipcRenderer.invoke("terminal-resize", cols, rows, chat),
    dispose: (chat?: string): Promise<void> => ipcRenderer.invoke("terminal-dispose", chat),
    onData: (cb: (data: string, chat: string) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: string, chat: string) => cb(data, chat);
      ipcRenderer.on("terminal-data", listener);
      return () => ipcRenderer.removeListener("terminal-data", listener);
    },
    onExit: (cb: (event: { exitCode: number; signal?: number; chat: string; closed?: boolean }) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, exit: { exitCode: number; signal?: number; chat: string; closed?: boolean }) => cb(exit);
      ipcRenderer.on("terminal-exit", listener);
      return () => ipcRenderer.removeListener("terminal-exit", listener);
    },
  },

  // Server-crash signal: main fires "server-crashed" when the spawned
  // node server exits uncleanly (OOM / SIGKILL / nonzero code). The
  // renderer can subscribe to clear stuck "typing…" state and show a
  // banner while main auto-restarts. Without this, a mid-stream crash
  // leaves the chat UI silently frozen.
  onServerCrash: (cb: (info: { code: number | null; signal: string | null }) => void) => {
    ipcRenderer.on("server-crashed", (_e, info) => cb(info));
  },

  // Desktop-health signal: main fires "desktop-build-stale" when boot found
  // desktop/dist older than desktop/src with no rebuild scheduled (failed
  // update pre-build / degraded deps), or node_modules rewritten by a foreign
  // package manager (pnpm) — see desktop/src/reconcile-surface.ts. Same
  // pattern as onServerCrash; shared-desktop.js surfaces it via the health
  // banner, using the optional headline as the banner lead-in.
  onDesktopBuildStale: (cb: (info: { reason: string; headline?: string }) => void) => {
    ipcRenderer.on("desktop-build-stale", (_e, info) => cb(info));
  },

  // Check if running inside desktop app
  isDesktop: true,
});

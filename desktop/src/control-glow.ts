// The glow around every screen while the agent drives the real mouse and
// keyboard, so whoever is at the machine can see it isn't them moving the
// cursor. One frameless, transparent, click-through, always-on-top window per
// display, rebuilt when displays change while it is up. Its content is
// protected from capture, so the agent's own screenshots don't show it.
// The server paces on/off (src/tools/computer-control-glow.ts); the panic
// hotkey takes it down here directly as well.
import { BrowserWindow, screen } from "electron";

const GLOW_HTML = `<!doctype html><html><head><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden}
body{box-sizing:border-box;border:3px solid rgba(217,119,87,.9);
box-shadow:inset 0 0 28px 8px rgba(217,119,87,.55);animation:p 2.4s ease-in-out infinite}
@keyframes p{50%{box-shadow:inset 0 0 40px 14px rgba(217,119,87,.35)}}
</style></head><body></body></html>`;

let windows: BrowserWindow[] = [];
let shown = false;

function openOn(display: Electron.Display): BrowserWindow {
  const win = new BrowserWindow({
    ...display.bounds,
    frame: false, transparent: true, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, hasShadow: false, show: false, alwaysOnTop: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true);
  win.setContentProtection(true);
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(GLOW_HTML)}`);
  win.once("ready-to-show", () => { if (!win.isDestroyed()) win.showInactive(); });
  return win;
}

function closeAll(): void {
  for (const w of windows) if (!w.isDestroyed()) w.destroy();
  windows = [];
}

function rebuild(): void {
  closeAll();
  if (shown) windows = screen.getAllDisplays().map(openOn);
}

let displayListeners = false;
function watchDisplays(): void {
  if (displayListeners) return;
  displayListeners = true;
  for (const ev of ["display-added", "display-removed", "display-metrics-changed"] as const) {
    screen.on(ev as "display-added", () => { if (shown) rebuild(); });
  }
}

/** Show (true) or take down (false) the glow on every display. */
export function setControlGlow(active: boolean): void {
  if (active === shown) return;
  shown = active;
  if (!active) { closeAll(); return; }
  try {
    watchDisplays();
    rebuild();
  } catch (e) {
    console.warn("[desktop] control glow failed:", e);
    closeAll();
  }
}

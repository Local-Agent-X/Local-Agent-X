// A live stream of one display, kept in a hidden window, for what a single
// capture is too slow for (a capture of a whole monitor takes ~0.3 s here):
//
//   - Screen watches: the server asks "tell me when this area changes" or
//     "when the screen holds still"; frames are sampled into small grayscale
//     grids about 30 times a second and checked here (screen-watch-detect.ts),
//     with no model call, so a key sequence can be stopped the moment
//     something happens (Handler mode, stage 2).
//   - Live looks: a capture request with `live` takes the stream's current
//     frame instead of a fresh full-resolution capture.
//
// The window loads a fixed page of our own (never a URL), in a partition of
// its own that allows only screen media. The page is written to a file and
// loaded from there: a data: or about:blank page is not a secure context, and
// Chromium gives it no navigator.mediaDevices at all, so the stream never
// started (2026-12-20). The stream uses the same Screen
// Recording grant desktopCapturer needs on the Mac. A stream nobody has used
// for IDLE_MS is closed.

import { app, BrowserWindow, desktopCapturer, screen, session } from "electron";
import { writeFileSync } from "fs";
import { join } from "path";
import type { DesktopRect, ScreenWatchEventMessage, ScreenWatchStartMessage } from "./contract/ipc.js";
import { displayAt, type NativeCaptureRequest, type NativeCaptureResult } from "./screen-capture-native";
import { WatchDetector } from "./screen-watch-detect";

const PARTITION = "screen-watch";
const IDLE_MS = 60_000;
const FRAME_MS = 33;
const GRID_W = 64;
const GRID_H = 36;
/** A stream wider than this is scaled down: enough for a look, cheap to sample. */
const STREAM_MAX_WIDTH = 1920;
/** A watch the server never stopped ends on its own after this long. */
const WATCH_MAX_MS = 30_000;
const START_TIMEOUT_MS = 5_000;

// The page: a video of the stream, and a canvas to sample or encode it.
const PAGE = `<!DOCTYPE html><html><body><video id="v" muted></video><canvas id="c"></canvas><script>
const v = document.getElementById("v"), c = document.getElementById("c"), ctx = c.getContext("2d", { willReadFrequently: true });
window.__start = async (id, w, h) => {
  const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: {
    chromeMediaSource: "desktop", chromeMediaSourceId: id, maxWidth: w, maxHeight: h, maxFrameRate: 30 } } });
  v.srcObject = s; await v.play(); return [v.videoWidth, v.videoHeight];
};
const draw = (x, y, w, h, ow, oh) => { const vw = v.videoWidth, vh = v.videoHeight; if (!vw) return false;
  c.width = ow; c.height = oh; ctx.drawImage(v, x * vw, y * vh, w * vw, h * vh, 0, 0, ow, oh); return true; };
window.__grid = (x, y, w, h, gw, gh) => { if (!draw(x, y, w, h, gw, gh)) return null;
  const d = ctx.getImageData(0, 0, gw, gh).data, g = new Array(gw * gh);
  for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 77 + d[i * 4 + 1] * 150 + d[i * 4 + 2] * 29) >> 8;
  return g; };
window.__image = (ow, oh, type, q) => draw(0, 0, 1, 1, ow, oh) ? c.toDataURL(type, q) : null;
window.__stop = () => { const s = v.srcObject; if (s) s.getTracks().forEach((t) => t.stop()); };
</script></body></html>`;

interface LiveStream { win: BrowserWindow; ready: Promise<boolean>; lastUse: number; idle?: ReturnType<typeof setInterval> }

const streams = new Map<number, LiveStream>();
const watches = new Map<number, () => void>();
let partitionReady = false;

function watchPartition(): Electron.Session {
  const s = session.fromPartition(PARTITION);
  if (!partitionReady) {
    partitionReady = true;
    s.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === "media"));
    s.setPermissionCheckHandler((_wc, permission) => permission === "media");
  }
  return s;
}

/** The display a server rectangle names, or none. */
function displayFor(bounds: DesktopRect): Electron.Display | undefined {
  return displayAt(screen.getAllDisplays(), bounds);
}

async function sourceIdFor(display: Electron.Display): Promise<string | null> {
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
  const byId = sources.find((s) => s.display_id && String(s.display_id) === String(display.id));
  const byIndex = sources[screen.getAllDisplays().findIndex((d) => d.id === display.id)];
  return (byId ?? byIndex)?.id ?? null;
}

/** The display's live stream, started when there is none. Null when it cannot start. */
async function streamFor(display: Electron.Display): Promise<LiveStream | null> {
  let live = streams.get(display.id);
  if (!live) {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { session: watchPartition(), nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    // The page is ours and stays put: no navigating, no new windows.
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const sf = display.scaleFactor || 1;
    const w = Math.round(display.size.width * sf), h = Math.round(display.size.height * sf);
    const k = Math.min(1, STREAM_MAX_WIDTH / w);
    const ready = (async () => {
      const id = await sourceIdFor(display);
      if (!id) return false;
      await win.loadFile(pagePath());
      const start = win.webContents.executeJavaScript(`window.__start(${JSON.stringify(id)}, ${Math.round(w * k)}, ${Math.round(h * k)})`);
      const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stream start timed out")), START_TIMEOUT_MS));
      await Promise.race([start, late]);
      return true;
    })().catch((e) => { console.warn(`[screen-watch] stream failed: ${(e as Error).message}`); return false; });
    live = { win, ready, lastUse: Date.now() };
    streams.set(display.id, live);
    const self = live;
    live.idle = setInterval(() => {
      if (Date.now() - self.lastUse > IDLE_MS && ![...watches.keys()].length) closeStream(display.id);
    }, 10_000);
  }
  live.lastUse = Date.now();
  if (!(await live.ready)) { closeStream(display.id); return null; }
  return live;
}

/** The page's file, written fresh before each load so it is always ours. */
function pagePath(): string {
  const path = join(app.getPath("userData"), "screen-watch.html");
  writeFileSync(path, PAGE, "utf8");
  return path;
}

function closeStream(displayId: number): void {
  const live = streams.get(displayId);
  if (!live) return;
  streams.delete(displayId);
  if (live.idle) clearInterval(live.idle);
  try {
    if (!live.win.isDestroyed()) {
      live.win.webContents.executeJavaScript("window.__stop && window.__stop()").catch(() => { /* closing anyway */ });
      live.win.destroy();
    }
  } catch { /* already gone */ }
}

/** The watched part of the display, as shares of it (the stream's own pixels differ from the server's). */
function areaShares(bounds: DesktopRect, area?: DesktopRect): [number, number, number, number] {
  if (!area) return [0, 0, 1, 1];
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  const x = clamp((area.x - bounds.x) / bounds.width), y = clamp((area.y - bounds.y) / bounds.height);
  const w = clamp(area.width / bounds.width), h = clamp(area.height / bounds.height);
  return [x, y, Math.max(0.001, Math.min(w, 1 - x)), Math.max(0.001, Math.min(h, 1 - y))];
}

/** Start a watch; events go back through `send` (armed, then fired or failed). */
export function startScreenWatch(msg: ScreenWatchStartMessage, send: (m: ScreenWatchEventMessage) => void): void {
  stopScreenWatch(msg.id);
  let active = true;
  watches.set(msg.id, () => { active = false; });
  const event = (state: ScreenWatchEventMessage["state"], extra: Partial<ScreenWatchEventMessage> = {}) =>
    send({ type: "lax:screen-watch-event", id: msg.id, state, ...extra });
  void (async () => {
    const display = displayFor(msg.bounds);
    const live = display ? await streamFor(display) : null;
    if (!live) { event("failed", { error: display ? "the screen stream did not start" : "no display at that rectangle" }); return; }
    const detector = new WatchDetector(msg.until, msg.stillMs);
    const [x, y, w, h] = areaShares(msg.bounds, msg.area);
    const began = Date.now();
    let armedAt = 0;
    while (active && Date.now() - began < WATCH_MAX_MS && !live.win.isDestroyed()) {
      const tick = Date.now();
      live.lastUse = tick;
      const grid = await live.win.webContents.executeJavaScript(`window.__grid(${x}, ${y}, ${w}, ${h}, ${GRID_W}, ${GRID_H})`).catch(() => null) as number[] | null;
      if (grid && active) {
        const wasArmed = detector.armed;
        const fired = detector.feed(grid, tick);
        if (!wasArmed) { armedAt = tick; event("armed"); }
        if (fired) { event("fired", { atMs: tick - armedAt }); break; }
      }
      await new Promise((r) => setTimeout(r, Math.max(0, FRAME_MS - (Date.now() - tick))));
    }
  })().catch((e) => event("failed", { error: (e as Error).message })).finally(() => watches.delete(msg.id));
}

export function stopScreenWatch(id: number): void {
  watches.get(id)?.();
  watches.delete(id);
}

/** End every watch and stream: the server that asked for them is gone. */
export function stopAllScreenWatches(): void {
  for (const id of [...watches.keys()]) stopScreenWatch(id);
  for (const id of [...streams.keys()]) closeStream(id);
}

/** The display's current frame from its live stream, or null to capture the usual way
 *  (a region, no such display, or a stream that will not start). The display is
 *  the one at `bounds`, else the `monitor`-th, else the primary, as a capture's is. */
export async function captureLive(req: NativeCaptureRequest): Promise<NativeCaptureResult | null> {
  if (req.region) return null;
  const displays = screen.getAllDisplays();
  const display = req.bounds ? displayFor(req.bounds) : (req.monitor != null ? displays[req.monitor] : undefined) ?? screen.getPrimaryDisplay();
  const live = display ? await streamFor(display) : null;
  if (!display || !live) return null;
  const sf = display.scaleFactor || 1;
  const full = req.bounds ?? { width: display.size.width * sf, height: display.size.height * sf };
  const scale = Math.min(1, Math.max(0.1, req.scale ?? 1));
  const width = Math.max(1, Math.round(full.width * scale)), height = Math.max(1, Math.round(full.height * scale));
  const format: "png" | "jpg" = req.format === "png" ? "png" : "jpg";
  const quality = Math.min(1, Math.max(0.01, (req.quality ?? 80) / 100));
  const type = format === "png" ? "image/png" : "image/jpeg";
  const url = await live.win.webContents.executeJavaScript(`window.__image(${width}, ${height}, ${JSON.stringify(type)}, ${quality})`).catch(() => null) as string | null;
  const b64 = url?.split(",", 2)[1];
  if (!b64) return null;
  return { ok: true, imageB64: b64, format, width, height };
}

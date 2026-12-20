/**
 * `until` on a `computer` action: run it while the desktop app watches the
 * screen live (desktop/src/screen-watch.ts), and stop it the moment the
 * watched thing happens.
 *
 *  - until:"changes": an area (x, y to to_x, to_y, the zoom's corners) no
 *    longer looks as it did when the action began: something appeared.
 *  - until:"still": the screen holds still for still_ms: a view that stopped
 *    scrolling, a page done loading.
 *
 * The check runs on this machine about 30 times a second, with no model call,
 * so "run right until the view stops scrolling" stops within a frame or two
 * of it. The watch is armed (it holds its first frame) before the action
 * starts, so nothing that happens at once is missed.
 */
import { desktopBridgeAvailable, desktopWatchScreen } from "../desktop-bridge.js";
import type { DesktopRect, ScreenWatchUntil } from "../desktop-contract/ipc.js";
import { frontWindow, lastFrame, lookMonitor, monitorHolding } from "./computer-frame.js";

/** How long the desktop app gets to start its stream and hold a first frame. */
export const ARM_TIMEOUT_MS = 4_000;
/** The abort reason an action is stopped with when its watch fired. */
export const WATCH_FIRED = "screen-watch-fired";

const NO_DESKTOP = "Watching the screen needs the Agent X desktop app.";

/** What to watch for, where, and for how long still. */
export interface WatchSpec { until: ScreenWatchUntil; area?: DesktopRect; stillMs?: number }

type Args = Record<string, unknown>;

/** The call's watch, none when it asks for none, or why it is refused. Its
 *  points are desktop pixels (computer-look.ts has already mapped screenshot ones). */
export function watchSpecOf(args: Args): WatchSpec | null | string {
  // "none" is the schema's default, there because models fill in every field.
  if (args.until == null || args.until === "" || args.until === "none") return null;
  if (args.until !== "changes" && args.until !== "still") return 'until is "changes" (an area changed) or "still" (the screen held still).';
  const n = (k: string) => (args[k] == null ? undefined : Number(args[k]));
  const [x, y, x2, y2] = [n("x"), n("y"), n("to_x"), n("to_y")];
  let area: DesktopRect | undefined;
  // Models fill every optional field: corners left at 0,0 to 0,0 mean no area.
  if ([x, y, x2, y2].some((v) => v !== undefined && v !== 0)) {
    if (![x, y, x2, y2].every((v) => v !== undefined && Number.isFinite(v))) return "An area to watch needs all four of x, y, to_x and to_y.";
    area = { x: Math.min(x!, x2!), y: Math.min(y!, y2!), width: Math.abs(x2! - x!), height: Math.abs(y2! - y!) };
    if (area.width < 2 || area.height < 2) return "The area to watch is too small: give its corners (x, y) and (to_x, to_y).";
  } else if (args.until === "changes") {
    return 'until:"changes" needs the area to watch: its corners x, y and to_x, to_y.';
  }
  const still = n("still_ms") || undefined; // 0, filled in, is no choice
  if (still !== undefined && (!Number.isFinite(still) || still < 50 || still > 5_000)) return "still_ms is 50 to 5000.";
  return { until: args.until, ...(area ? { area } : {}), ...(still !== undefined ? { stillMs: Math.round(still) } : {}) };
}

/** What a watched action came to: when the watch fired (ms after it armed), if it did. */
export interface Watched { firedAtMs?: number; failed?: string }

/**
 * Run `act` under a watch. Resolves with when it fired, or a refusal string
 * when no watch could start (no desktop app, no stream). The action gets a
 * signal that the watch fires as well as the caller's; when the watch stopped
 * it, the abort it throws is swallowed here.
 */
export async function runWatched(
  spec: WatchSpec, sessionId: string, signal: AbortSignal | undefined,
  act: (signal: AbortSignal) => Promise<void>,
): Promise<Watched | string> {
  if (!desktopBridgeAvailable()) return NO_DESKTOP;
  const bounds = await watchedMonitor(spec.area, sessionId);
  if (!bounds) return "No monitor found to watch.";
  const stopper = new AbortController();
  const out: Watched = {};
  let armed!: (ok: string | null) => void;
  const ready = new Promise<string | null>((r) => { armed = r; });
  const stop = desktopWatchScreen({ bounds, until: spec.until, ...(spec.area ? { area: spec.area } : {}), ...(spec.stillMs ? { stillMs: spec.stillMs } : {}) }, (e) => {
    if (e.state === "armed") armed(null);
    else if (e.state === "failed") { armed(e.error ?? "the watch failed"); out.failed = e.error ?? "the watch failed"; }
    else if (e.state === "fired") { out.firedAtMs = e.atMs ?? 0; stopper.abort(WATCH_FIRED); }
  });
  if (!stop) return NO_DESKTOP;
  try {
    const timer = setTimeout(() => armed("the screen stream did not start in time"), ARM_TIMEOUT_MS);
    const why = await ready.finally(() => clearTimeout(timer));
    if (why) return `Could not watch the screen: ${why}.`;
    const both = signal ? AbortSignal.any([signal, stopper.signal]) : stopper.signal;
    try {
      await act(both);
    } catch (e) {
      if (out.firedAtMs === undefined || signal?.aborted) throw e;
    }
    return out;
  } finally {
    stop();
  }
}

/** The monitor holding the area, else the one a look would show. */
async function watchedMonitor(area: DesktopRect | undefined, sessionId: string): Promise<DesktopRect | null> {
  const { listMonitors } = await import("../screen-capture.js");
  const monitors = listMonitors();
  const m = area
    ? monitorHolding(monitors, area.x + area.width / 2, area.y + area.height / 2)
    : lookMonitor(monitors, await frontWindow(), {}, lastFrame(sessionId));
  return m ? { x: m.x, y: m.y, width: m.width, height: m.height } : null;
}

/** The line a watched action's result ends with. */
export function watchedLine(spec: WatchSpec, w: Watched): string {
  if (w.firedAtMs !== undefined) {
    return spec.until === "changes"
      ? `Stopped ${w.firedAtMs} ms in: the watched area changed.`
      : `Stopped ${w.firedAtMs} ms in: the screen held still.`;
  }
  if (w.failed) return `The screen watch failed partway (${w.failed}), so nothing stopped it early.`;
  return spec.until === "changes" ? "The watched area did not change." : "The screen never held still.";
}

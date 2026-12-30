/**
 * The screenshot a model last saw, per session, and the mapping from its
 * pixels to the desktop's.
 *
 * screen_capture returns a scaled image (half size by default) while the
 * `computer` tool takes absolute virtual-desktop pixels, and nothing told the
 * model to convert: a target seen at (400, 300) in a half-size capture of a
 * 1920x1080 primary sits at (800, 600) on the desktop, and a model clicking
 * what it saw clicked half-way to it. A second monitor adds an offset on top.
 * So every capture records what it covered, and a `computer` call that passes
 * space:"screenshot" gives coordinates in that image, which are mapped here.
 *
 * `captureLook` is the post-action frame: an action with look:true returns the
 * screen as it is after acting, so the model sees the result of each step
 * without a separate screen_capture round.
 *
 * The capture module is imported lazily, so the driver-only paths never load it.
 */
import type { MonitorInfo } from "../screen-capture.js";
import { foregroundMonitorName } from "./foreground-monitor-win.js";
import { inputPlatformSupported } from "./input-driver.js";

/** What one screenshot covered: a monitor's desktop rectangle, drawn at a size. */
export interface CapturedFrame {
  monitorIndex: number;
  /** The monitor's top-left on the virtual desktop. */
  originX: number;
  originY: number;
  /** The monitor's size in desktop pixels. */
  nativeWidth: number;
  nativeHeight: number;
  /** The image's size in pixels. */
  width: number;
  height: number;
  /** A part of the monitor seen up close (computer-zoom.ts), not all of it. */
  zoomed?: true;
}

/** A frame no wider than this: enough to read UI text, small enough to send every step. */
export const LOOK_MAX_WIDTH = 1280;

/** The capture scale that makes an area `width` desktop units wide at most
 *  LOOK_MAX_WIDTH pixels. A capture's scale is of device pixels, so a Retina
 *  Mac's (2 per point) counts double: without it every Mac look was 2560
 *  wide, four times the pixels meant (2026-12-20). */
export function lookScale(width: number, monitor: { pixelRatio?: number }): number {
  return Math.min(1, LOOK_MAX_WIDTH / (width * (monitor.pixelRatio ?? 1)));
}
/** How long an action is given to repaint before its frame is taken. */
export const LOOK_SETTLE_MS = 250;

const lastFrames = new Map<string, CapturedFrame>();

export function recordFrame(sessionId: string, frame: CapturedFrame): void {
  lastFrames.set(sessionId, frame);
}

export function lastFrame(sessionId: string): CapturedFrame | undefined {
  return lastFrames.get(sessionId);
}

/** Forget a session's frame. */
export function clearFrame(sessionId: string): void {
  lastFrames.delete(sessionId);
}

/** A point in the frame's image, on the desktop. Rounded: the driver takes whole pixels. */
export function frameToDesktop(frame: CapturedFrame, x: number, y: number): { x: number; y: number } {
  return {
    x: Math.round(frame.originX + (x * frame.nativeWidth) / frame.width),
    y: Math.round(frame.originY + (y * frame.nativeHeight) / frame.height),
  };
}

/** The line a result carries so the model knows which pixels it is looking at. */
export function frameLine(frame: CapturedFrame): string {
  if (frame.zoomed) {
    return (
      `Zoomed view ${frame.width}x${frame.height} of the desktop from (${frame.originX}, ${frame.originY}) to ` +
      `(${frame.originX + frame.nativeWidth}, ${frame.originY + frame.nativeHeight}). ` +
      `To click something you see in it, pass its pixel position in this image with space:"screenshot".`
    );
  }
  return (
    `Screenshot ${frame.width}x${frame.height} of monitor index ${frame.monitorIndex} ` +
    `(${frame.nativeWidth}x${frame.nativeHeight} at desktop (${frame.originX}, ${frame.originY})). ` +
    `To click something you see in it, pass its pixel position in this image with space:"screenshot".`
  );
}

/** Which screen a frame shows, for the picture's `_image.screen`. */
export function screenOf(frame: Pick<CapturedFrame, "monitorIndex" | "zoomed">, part = frame.zoomed === true): { id: string; part?: true } {
  return { id: `monitor ${frame.monitorIndex}`, ...(part ? { part: true as const } : {}) };
}

/** The frame a capture of `monitor` produced, from the monitor's rectangle and the image size. */
export function frameOf(
  monitor: Pick<MonitorInfo, "index" | "x" | "y" | "width" | "height">,
  image: { width: number; height: number },
): CapturedFrame {
  return {
    monitorIndex: monitor.index, originX: monitor.x, originY: monitor.y,
    nativeWidth: monitor.width, nativeHeight: monitor.height, width: image.width, height: image.height,
  };
}

/** The monitor holding a desktop point, or undefined when none does. */
export function monitorHolding(monitors: readonly MonitorInfo[], x: number | undefined, y: number | undefined): MonitorInfo | undefined {
  if (x == null || y == null) return undefined;
  return monitors.find((m) => x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height);
}

/** The monitor holding a desktop point, else the primary. */
export function monitorAt(monitors: readonly MonitorInfo[], x: number | undefined, y: number | undefined): MonitorInfo | undefined {
  return monitorHolding(monitors, x, y) ?? monitors.find((m) => m.primary) ?? monitors[0];
}

/** The window that has the keyboard focus: its title and desktop rectangle,
 *  and, where Windows says, the device name of the monitor holding it. */
export interface FrontWindow { title: string; x: number; y: number; width: number; height: number; monitorName?: string }

/** The focused window, from the input library's own window query, or null
 *  where it did not load or the OS would not say. */
export async function frontWindow(): Promise<FrontWindow | null> {
  // Only where the driver runs: on Linux the import below can end the process
  // (a vitest worker died on every CI run once each action named its window).
  if (!inputPlatformSupported()) return null;
  try {
    const { getActiveWindow } = await import("@nut-tree-fork/nut-js");
    const win = await getActiveWindow();
    const title = await win.title;
    // The title alone still answers "which window": the private-content gate
    // needs only it. A rectangle the OS will not give is 0x0, which no monitor
    // holds, so the look falls back to the point or the last frame.
    const region = await Promise.resolve(win.region).catch(() => null);
    // The rectangle above is clipped to the primary monitor, so on Windows the
    // monitor comes from the OS by name (foreground-monitor-win.ts).
    const monitorName = foregroundMonitorName() ?? undefined;
    const rect = region
      ? { x: region.left, y: region.top, width: region.width, height: region.height }
      : { x: 0, y: 0, width: 0, height: 0 };
    return { title, ...rect, ...(monitorName ? { monitorName } : {}) };
  } catch {
    return null; // no window query on this machine: the look falls back to the point or the last frame
  }
}

/**
 * Which monitor an action's look shows. The focused window's comes first: an
 * action that opens or switches a window (win+e, a Run command, alt+tab) has
 * no point, and Windows puts the new window on the monitor it chooses, so a
 * look pinned to the last frame showed the other screen and the model, seeing
 * no change, opened the window again (qwen4 opened File Explorer six times on
 * a two-monitor desktop, 2026-12-17). Then the action's point, then the
 * monitor the session last looked at, then the primary.
 */
export function lookMonitor(
  monitors: readonly MonitorInfo[],
  front: FrontWindow | null,
  near: { x?: number; y?: number },
  previous: CapturedFrame | undefined,
): MonitorInfo | undefined {
  return windowMonitor(monitors, front)
    ?? monitorHolding(monitors, near.x, near.y)
    ?? (previous && monitors.find((m) => m.index === previous.monitorIndex))
    ?? monitorAt(monitors, undefined, undefined);
}

/** The monitor holding the window: the one Windows named, else the one
 *  holding its centre; none for a window with neither. */
function windowMonitor(monitors: readonly MonitorInfo[], front: FrontWindow | null): MonitorInfo | undefined {
  const named = front?.monitorName ? monitors.find((m) => m.name === front.monitorName) : undefined;
  if (named) return named;
  if (!front || front.width <= 0 || front.height <= 0) return undefined;
  return monitorHolding(monitors, front.x + front.width / 2, front.y + front.height / 2);
}

/** The line a look carries naming the focused window, so whether an action
 *  opened or switched one is a fact in the result, not a guess from pixels
 *  that may have been taken before the window drew. */
export function frontWindowLine(front: FrontWindow | null, monitors: readonly MonitorInfo[]): string {
  if (!front) return "";
  const on = windowMonitor(monitors, front);
  const where = on ? ` on monitor index ${on.index}` : "";
  return `Focused window: ${front.title ? JSON.stringify(front.title) : "(untitled)"}${where}.`;
}

/**
 * Screenshot after an action, recorded as the session's frame, of the monitor
 * `lookMonitor` picks. `window` names the focused window for the result.
 */
export async function captureLook(
  sessionId: string,
  near: { x?: number; y?: number },
): Promise<{ b64: string; mime: "image/jpeg"; frame: CapturedFrame; window: string }> {
  const { captureScreenSmart, listMonitors } = await import("../screen-capture.js");
  await new Promise((r) => setTimeout(r, LOOK_SETTLE_MS));
  const monitors = listMonitors();
  const front = await frontWindow();
  const monitor = lookMonitor(monitors, front, near, lastFrame(sessionId));
  if (!monitor) throw new Error("No monitor found to capture.");
  const scale = lookScale(monitor.width, monitor);
  // From the desktop app's live stream when it has one: a look every step.
  const shot = await captureScreenSmart({ monitor: monitor.index, format: "jpg", quality: 70, scale, live: true });
  const frame = frameOf(monitor, shot);
  recordFrame(sessionId, frame);
  return { b64: shot.image.toString("base64"), mime: "image/jpeg", frame, window: frontWindowLine(front, monitors) };
}

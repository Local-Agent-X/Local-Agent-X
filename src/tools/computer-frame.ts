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
}

/** A frame no wider than this: enough to read UI text, small enough to send every step. */
export const LOOK_MAX_WIDTH = 1280;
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
  return (
    `Screenshot ${frame.width}x${frame.height} of monitor index ${frame.monitorIndex} ` +
    `(${frame.nativeWidth}x${frame.nativeHeight} at desktop (${frame.originX}, ${frame.originY})). ` +
    `To click something you see in it, pass its pixel position in this image with space:"screenshot".`
  );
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

/** The monitor holding a desktop point, else the primary. */
export function monitorAt(monitors: readonly MonitorInfo[], x: number | undefined, y: number | undefined): MonitorInfo | undefined {
  if (x != null && y != null) {
    const hit = monitors.find((m) => x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height);
    if (hit) return hit;
  }
  return monitors.find((m) => m.primary) ?? monitors[0];
}

/**
 * Screenshot after an action, recorded as the session's frame. Taken of the
 * monitor the session last looked at, or the one the action's point is on, so
 * a model working on a second screen keeps seeing it.
 */
export async function captureLook(
  sessionId: string,
  near: { x?: number; y?: number },
): Promise<{ b64: string; mime: "image/jpeg"; frame: CapturedFrame }> {
  const { captureScreenSmart, listMonitors } = await import("../screen-capture.js");
  await new Promise((r) => setTimeout(r, LOOK_SETTLE_MS));
  const monitors = listMonitors();
  const previous = lastFrame(sessionId);
  const monitor = (previous && monitors.find((m) => m.index === previous.monitorIndex)) ?? monitorAt(monitors, near.x, near.y);
  if (!monitor) throw new Error("No monitor found to capture.");
  const scale = Math.min(1, LOOK_MAX_WIDTH / monitor.width);
  const shot = await captureScreenSmart({ monitor: monitor.index, format: "jpg", quality: 70, scale });
  const frame = frameOf(monitor, shot);
  recordFrame(sessionId, frame);
  return { b64: shot.image.toString("base64"), mime: "image/jpeg", frame };
}

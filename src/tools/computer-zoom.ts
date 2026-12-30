/**
 * The `computer` action that looks closer: a part of the screen, captured at
 * the desktop's own resolution instead of scaled down to the look's width.
 *
 * A look is a whole monitor at 1280 pixels wide, two thirds of a 1920 one, so
 * a form's tick lines 15 desktop pixels apart sit 10 image pixels apart, and
 * an X aimed at one landed on the next: filling in a PDF survey, five X's
 * were placed, undone and placed again over seven steps (live, 2026-12-18).
 * Zoomed, the same lines are 15 pixels apart in the image, and the frame is
 * recorded, so space:"screenshot" points in the zoomed image map to the
 * desktop exactly as a look's do.
 */
import type { ToolDefinition } from "../types.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { frameLine, LOOK_SETTLE_MS, lookScale, monitorHolding, recordFrame, screenOf, type CapturedFrame } from "./computer-frame.js";

/** The smallest side worth zooming to: less is too little to see where you are. */
export const ZOOM_MIN_SIDE = 120;

/** The desktop rectangle a zoom asks for, from its two corners, clipped to the
 *  monitor holding its top-left; null when no monitor holds it. */
export function zoomRect(
  monitors: ReadonlyArray<{ index: number; x: number; y: number; width: number; height: number }>,
  corners: { x: number; y: number; to_x: number; to_y: number },
): { monitor: number; x: number; y: number; width: number; height: number } | null {
  const left = Math.min(corners.x, corners.to_x), top = Math.min(corners.y, corners.to_y);
  const right = Math.max(corners.x, corners.to_x), bottom = Math.max(corners.y, corners.to_y);
  const m = monitorHolding(monitors as never, left, top);
  if (!m) return null;
  const width = Math.max(ZOOM_MIN_SIDE, Math.min(right, m.x + m.width) - left);
  const height = Math.max(ZOOM_MIN_SIDE, Math.min(bottom, m.y + m.height) - top);
  const x = Math.max(m.x, Math.min(left, m.x + m.width - width));
  const y = Math.max(m.y, Math.min(top, m.y + m.height - height));
  return { monitor: m.index, x: Math.round(x), y: Math.round(y), width: Math.round(Math.min(width, m.width)), height: Math.round(Math.min(height, m.height)) };
}

type Monitor = { index: number; x: number; y: number; width: number; height: number };
type Rect = { x: number; y: number; width: number; height: number };

/**
 * The area as a JPEG. On Windows a region through ffmpeg took ~6 s; the
 * desktop app captures a whole monitor in ~0.3 s (screen-capture.ts), so
 * there the monitor is taken at full size and the area cut from it. Elsewhere
 * the capture takes the region itself (the macOS desktop app crops natively).
 */
async function captureArea(monitor: Monitor, rect: Rect, scale: number): Promise<{ image: Buffer; width: number; height: number }> {
  const { captureScreenSmart } = await import("../screen-capture.js");
  const region = { x: rect.x - monitor.x, y: rect.y - monitor.y, width: rect.width, height: rect.height };
  if (process.platform !== "win32") {
    return captureScreenSmart({ monitor: monitor.index, format: "jpg", quality: 80, scale, region });
  }
  const whole = await captureScreenSmart({ monitor: monitor.index, format: "jpg", quality: 92, scale: 1 });
  // The capture may come back at another size than the monitor's desktop pixels (a scaled display): cut in its pixels.
  const kx = whole.width / monitor.width, ky = whole.height / monitor.height;
  const sharp = (await import("sharp")).default;
  const width = Math.round(rect.width * scale), height = Math.round(rect.height * scale);
  const image = await sharp(whole.image)
    .extract({ left: Math.round(region.x * kx), top: Math.round(region.y * ky), width: Math.round(region.width * kx), height: Math.round(region.height * ky) })
    .resize(width, height)
    .jpeg({ quality: 80 })
    .toBuffer();
  return { image, width, height };
}

export const zoomTool: ToolDefinition = {
  name: "computer_zoom",
  description:
    "See part of the screen up close, at full resolution: give its top-left (x, y) and bottom-right (to_x, to_y). " +
    "Use it before placing something small (a tick on one line of a form, a tiny button).",
  parameters: {
    type: "object",
    properties: {
      x: { type: "number", description: "Left edge" }, y: { type: "number", description: "Top edge" },
      to_x: { type: "number", description: "Right edge" }, to_y: { type: "number", description: "Bottom edge" },
    },
    required: ["x", "y", "to_x", "to_y"],
  },
  async execute(args) {
    const corners = { x: Number(args.x), y: Number(args.y), to_x: Number(args.to_x), to_y: Number(args.to_y) };
    if (!Object.values(corners).every(Number.isFinite)) return { content: "Give the area's corners: x, y, to_x, to_y.", isError: true };
    const { listMonitors } = await import("../screen-capture.js");
    const monitors = listMonitors();
    const rect = zoomRect(monitors, corners);
    if (!rect) return { content: "That area is on no monitor. Check the points against your last screenshot.", isError: true };
    const monitor = monitors.find((m) => m.index === rect.monitor)!;
    await new Promise((r) => setTimeout(r, LOOK_SETTLE_MS));
    const scale = lookScale(rect.width, monitor);
    const shot = await captureArea(monitor, rect, scale);
    const frame: CapturedFrame = {
      monitorIndex: rect.monitor, originX: rect.x, originY: rect.y,
      nativeWidth: rect.width, nativeHeight: rect.height, width: shot.width, height: shot.height, zoomed: true,
    };
    recordFrame(sessionIdOf(args) ?? "default", frame);
    return {
      content: frameLine(frame),
      _image: { mime: "image/jpeg", b64: shot.image.toString("base64"), path: "screen-capture", question: "This part of the screen, up close.", screen: screenOf(frame) },
    } as never;
  },
};

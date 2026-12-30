import { beforeEach, describe, expect, it, vi } from "vitest";

const cap = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("../screen-capture.js", () => ({
  listMonitors: () => [
    { index: 0, name: "a", x: 0, y: 0, width: 1920, height: 1080, primary: true },
    { index: 1, name: "b", x: 1920, y: 0, width: 1920, height: 1080, primary: false },
  ],
  captureScreenSmart: vi.fn(async (opts: { monitor: number; region?: { width: number; height: number }; scale: number }) => {
    cap.calls.push(opts);
    const sharp = (await import("sharp")).default;
    const width = opts.region ? Math.round(opts.region.width * opts.scale) : 1920, height = opts.region ? Math.round(opts.region.height * opts.scale) : 1080;
    const image = await sharp({ create: { width, height, channels: 3, background: "#fff" } }).jpeg().toBuffer();
    return { image, format: "jpg", width, height, capturedAt: "" };
  }),
}));

import { zoomRect, zoomTool, ZOOM_MIN_SIDE } from "./computer-zoom.js";
import { clearFrame, frameToDesktop, lastFrame } from "./computer-frame.js";

const monitors = [
  { index: 0, x: 0, y: 0, width: 1920, height: 1080 },
  { index: 1, x: 1920, y: 0, width: 1920, height: 1080 },
];

beforeEach(() => { cap.calls = []; clearFrame("zoom-test"); });

describe("zoomRect", () => {
  it("takes the corners in either order, on the monitor holding the top-left", () => {
    expect(zoomRect(monitors, { x: 900, y: 700, to_x: 600, to_y: 500 })).toEqual({ monitor: 0, x: 600, y: 500, width: 300, height: 200 });
  });

  it("clips to that monitor and keeps a sliver big enough to see", () => {
    const r = zoomRect(monitors, { x: 1850, y: 1070, to_x: 2100, to_y: 1075 })!;
    expect(r.monitor).toBe(0);
    expect(r.width).toBe(ZOOM_MIN_SIDE);
    expect(r.x + r.width).toBeLessThanOrEqual(1920);
    expect(r.y + r.height).toBeLessThanOrEqual(1080);
  });

  it("is null off every monitor", () => {
    expect(zoomRect(monitors, { x: -50, y: -50, to_x: -10, to_y: -10 })).toBeNull();
  });
});

describe("computer zoom", () => {
  it("captures the area at full resolution and maps its pixels back to the desktop", async () => {
    const r = await zoomTool.execute({ _sessionId: "zoom-test", x: 2400, y: 800, to_x: 2700, to_y: 950 });
    // Windows takes the whole monitor and cuts the area from it; elsewhere the capture takes the region.
    expect(cap.calls).toEqual([process.platform === "win32"
      ? expect.objectContaining({ monitor: 1, scale: 1 })
      : expect.objectContaining({ monitor: 1, scale: 1, region: { x: 480, y: 800, width: 300, height: 150 } })]);
    expect(r.content).toContain("Zoomed view 300x150 of the desktop from (2400, 800) to (2700, 950)");
    expect((r as { _image?: { screen?: unknown } })._image?.screen).toEqual({ id: "monitor 1", part: true });
    const frame = lastFrame("zoom-test")!;
    expect(frameToDesktop(frame, 150, 75)).toEqual({ x: 2550, y: 875 });
  });

  it("scales a wide area down to the look's width", async () => {
    const r = await zoomTool.execute({ _sessionId: "zoom-test", x: 0, y: 0, to_x: 1920, to_y: 500 });
    expect(r.content).toContain("Zoomed view 1280x333");
  });

  it("refuses an area without its corners", async () => {
    expect((await zoomTool.execute({ x: 1, y: 2 })).isError).toBe(true);
    expect(cap.calls).toEqual([]);
  });
});

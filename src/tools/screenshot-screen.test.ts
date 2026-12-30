// A screenshot says which screen it shows, so a newer one replaces only an
// older one of the same screen (canonical-loop/turn-loop/supersede-screenshots.ts).
import { describe, expect, it, vi } from "vitest";

vi.mock("../screen-capture.js", () => ({
  captureScreenSmart: async () => ({ image: Buffer.from("ABC"), width: 960, height: 540 }),
  listMonitors: () => [
    { index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: false, name: "A" },
    { index: 1, x: 1920, y: 0, width: 1920, height: 1080, primary: true, name: "B" },
  ],
}));

import sharp from "sharp";
import type { ToolResult } from "../types.js";
import { deviceScreenshotResult } from "./android-tools/capture.js";
import { screenCaptureTool } from "./vision-tools.js";

const screenOfCapture = async (args: Record<string, unknown>) => ((await screenCaptureTool.execute(args)) as ToolResult)._image?.screen;

describe("the screen a screenshot names", () => {
  it("screen_capture: the monitor captured, the primary when none was named, and a region as a part of it", async () => {
    expect(await screenOfCapture({ monitor: 0 })).toEqual({ id: "monitor 0" });
    expect(await screenOfCapture({})).toEqual({ id: "monitor 1" });
    expect(await screenOfCapture({ monitor: 0, region: { x: 0, y: 0, width: 200, height: 100 } })).toEqual({ id: "monitor 0", part: true });
  });

  it("android and ios: the device", async () => {
    const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } }).png().toBuffer();
    expect((await deviceScreenshotResult(png, "android", "emulator-5554"))._image?.screen).toEqual({ id: "android emulator-5554" });
    expect((await deviceScreenshotResult(png, "ios", "iPhone 17"))._image?.screen).toEqual({ id: "ios iPhone 17" });
  });
});

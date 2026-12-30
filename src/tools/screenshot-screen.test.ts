// A screenshot says which screen it shows, so newer ones take the place only of
// older ones of the same screen, and where it was saved, to be seen in again (canonical-loop/turn-loop/supersede-screenshots.ts).
import { describe, expect, it, vi } from "vitest";

vi.mock("../screen-capture.js", () => ({
  captureScreenSmart: async () => ({ image: Buffer.from("ABC"), width: 960, height: 540 }),
  listMonitors: () => [
    { index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: false, name: "A" },
    { index: 1, x: 1920, y: 0, width: 1920, height: 1080, primary: true, name: "B" },
  ],
}));

import sharp from "sharp";
import type { Page } from "playwright";
import { screenshotAsBase64 } from "../browser/page-ops.js";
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
    expect((await deviceScreenshotResult(png, "android", "emulator-5554"))._image?.screen).toEqual({ id: "android emulator-5554", path: expect.stringContaining("android-screenshot-") });
    expect((await deviceScreenshotResult(png, "ios", "iPhone 17"))._image?.screen).toEqual({ id: "ios iPhone 17", path: expect.stringContaining("ios-screenshot-") });
  });

  it("browser: the tab, its address and its size, and the saved file", async () => {
    const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: "red" } }).png().toBuffer();
    const tab = (width: number) => {
      const page = { at: "https://acme.test/a", screenshot: async () => png, title: async () => "Acme", url: () => page.at, viewportSize: () => ({ width, height: 800 }) };
      return page;
    };
    const shown = async (page: ReturnType<typeof tab>) => (await screenshotAsBase64(page as unknown as Page, "chromium")).image?.screen;
    const desktop = tab(1280), phone = tab(390);
    const first = await shown(desktop);
    expect(first).toEqual({ id: expect.any(String), page: { id: expect.any(String) }, path: expect.stringContaining("browser-screenshot-") });
    expect(first?.id).not.toContain("acme"); // an address can carry a credential
    expect((await shown(desktop))?.id).toBe(first?.id);
    expect((await shown(phone))?.id).not.toBe(first?.id);
    desktop.at = "https://acme.test/b";
    expect((await shown(desktop))?.id).not.toBe(first?.id);
    expect((await shown(desktop))?.page).not.toEqual(first?.page);
    desktop.at = "https://acme.test/a?tab=2#open"; // another address of the same page
    expect((await shown(desktop))?.id).not.toBe(first?.id);
    expect((await shown(desktop))?.page).toEqual(first?.page);
    expect((await shown(phone))?.page).not.toEqual(first?.page);
  });
});

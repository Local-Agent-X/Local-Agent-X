/**
 * frontWindow loads the input library's native addon only where the driver
 * runs (input-driver.ts `inputPlatformSupported`). On Linux the load can end
 * the process, which no catch survives: a vitest worker died on every CI run.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

let loads = 0;
vi.mock("@nut-tree-fork/nut-js", () => {
  loads++;
  return { getActiveWindow: vi.fn(async () => ({ title: Promise.resolve("Notepad"), region: Promise.resolve(null) })) };
});
vi.mock("./foreground-monitor-win.js", () => ({ foregroundMonitorName: () => null }));

const { frontWindow } = await import("./computer-frame.js");

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const onPlatform = (p: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: p });
afterEach(() => { Object.defineProperty(process, "platform", platform); });

describe("frontWindow by platform", () => {
  it("answers null on Linux without loading the native addon", async () => {
    onPlatform("linux");
    expect(await frontWindow()).toBeNull();
    expect(loads).toBe(0);
  });

  it("asks the input library where the driver runs", async () => {
    onPlatform("win32");
    expect(await frontWindow()).toEqual({ title: "Notepad", x: 0, y: 0, width: 0, height: 0 });
    expect(loads).toBe(1);
  });
});

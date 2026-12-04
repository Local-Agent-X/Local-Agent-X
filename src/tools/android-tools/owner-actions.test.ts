// The owner's actions from the app's Android tab run the agent's own handlers
// (owner-actions.ts). The tab's Start Emulator once called startEmulator with
// its own arguments, and the tab had no way to touch the screen (2026-12-03).
import { beforeEach, describe, expect, it, vi } from "vitest";

const android = vi.hoisted(() => ({
  sdk: { sdkRoot: "/sdk", hasAdb: true, hasEmulator: true, hasCmdlineTools: true },
  tap: vi.fn(async () => {}),
  swipe: vi.fn(async () => {}),
  typeText: vi.fn(async () => {}),
  keyEvent: vi.fn(async () => {}),
  startEmulator: vi.fn(async () => ({ serial: "emulator-5554" })),
  listAvds: vi.fn(async () => ["lax_default"]),
  holdDevice: vi.fn(() => null),
}));

vi.mock("../../android/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../android/index.js")>()),
  checkAndroidSdk: () => android.sdk,
  tap: android.tap,
  swipe: android.swipe,
  typeText: android.typeText,
  keyEvent: android.keyEvent,
  startEmulator: android.startEmulator,
  listAvds: android.listAvds,
  holdDevice: android.holdDevice,
}));

import { runOwnerAndroidAction } from "./owner-actions.js";

beforeEach(() => {
  vi.clearAllMocks();
  android.sdk = { sdkRoot: "/sdk", hasAdb: true, hasEmulator: true, hasCmdlineTools: true };
});

describe("the owner's actions run the agent's handlers", () => {
  it("a tap, swipe, typing and a key reach the named device in the tool's argument names", async () => {
    expect((await runOwnerAndroidAction("tap", { device: "R5CX533P76L", x: 10, y: 20 })).isError).toBeFalsy();
    await runOwnerAndroidAction("swipe", { device: "R5CX533P76L", x: 1, y: 2, x2: 3, y2: 4, duration_ms: 250 });
    await runOwnerAndroidAction("type_text", { device: "R5CX533P76L", text: "Water" });
    await runOwnerAndroidAction("key_event", { device: "R5CX533P76L", key: "back" });
    expect(android.tap).toHaveBeenCalledWith("R5CX533P76L", 10, 20);
    expect(android.swipe).toHaveBeenCalledWith("R5CX533P76L", 1, 2, 3, 4, 250);
    expect(android.typeText).toHaveBeenCalledWith("R5CX533P76L", "Water");
    expect(android.keyEvent).toHaveBeenCalledWith("R5CX533P76L", "back");
  });

  it("an agent holding the device does not lock the owner out", async () => {
    await runOwnerAndroidAction("tap", { device: "R5CX533P76L", x: 1, y: 1 });
    expect(android.holdDevice).not.toHaveBeenCalled();
    expect(android.tap).toHaveBeenCalled();
  });

  it("Start Emulator boots the agent's default AVD, and checks a named one exists", async () => {
    const started = await runOwnerAndroidAction("start_emulator", {});
    expect(started.isError).toBeFalsy();
    expect(started.content).toContain("emulator-5554");
    expect(android.startEmulator).toHaveBeenCalledWith("lax_default");
    const missing = await runOwnerAndroidAction("start_emulator", { avd_name: "nope" });
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain('AVD "nope" not found');
  });

  it("the SDK gate the agent meets applies to the owner too", async () => {
    android.sdk = { ...android.sdk, hasEmulator: false };
    const r = await runOwnerAndroidAction("start_emulator", {});
    expect(r.isError).toBe(true);
    expect(r.content).toContain("emulator binary not found");
    expect(android.startEmulator).not.toHaveBeenCalled();
  });

  it("refuses an action the tab has no business running, and reports a handler's failure", async () => {
    const r = await runOwnerAndroidAction("install_apk", { device: "x", apk_path: "/a.apk" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('Unknown action "install_apk"');
    android.tap.mockRejectedValueOnce(new Error("device offline"));
    const failed = await runOwnerAndroidAction("tap", { device: "x", x: 1, y: 1 });
    expect(failed).toMatchObject({ isError: true, content: "Android error: device offline" });
  });
});

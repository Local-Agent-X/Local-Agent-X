// The Android tab's control routes: Start Emulator and the owner's hand on the
// mirrored screen go through the agent's own handlers
// (tools/android-tools/owner-actions.ts), down to the same adb calls.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";

const android = vi.hoisted(() => ({
  tap: vi.fn(async () => {}),
  keyEvent: vi.fn(async () => {}),
  startEmulator: vi.fn(async () => ({ serial: "emulator-5554" })),
  listAvds: vi.fn(async () => ["lax_default"]),
}));

vi.mock("../../android/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../android/index.js")>()),
  checkAndroidSdk: () => ({ sdkRoot: "/sdk", hasAdb: true, hasEmulator: true, hasCmdlineTools: true }),
  tap: android.tap,
  keyEvent: android.keyEvent,
  startEmulator: android.startEmulator,
  listAvds: android.listAvds,
}));

import { handleAndroidRoutes } from "./android.js";

type Args = Parameters<typeof handleAndroidRoutes>;

async function post(path: string, body: unknown) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = {
    statusCode: 0,
    body: "",
    writeHead(status: number) { res.statusCode = status; return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  const handled = await handleAndroidRoutes(
    "POST", new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], {} as Args[4], "operator" as Args[5],
  );
  return { handled, status: res.statusCode, body: JSON.parse(res.body || "{}") as Record<string, unknown> };
}

beforeEach(() => vi.clearAllMocks());

describe("POST /api/android/input", () => {
  it("a tap on the mirrored screen taps the device", async () => {
    const r = await post("/api/android/input", { device: "R5CX533P76L", action: "tap", x: 540, y: 1200 });
    expect(r).toMatchObject({ handled: true, status: 200, body: { ok: true } });
    expect(android.tap).toHaveBeenCalledWith("R5CX533P76L", 540, 1200);
  });

  it("the toolbar's Back is a key_event on the shown device", async () => {
    await post("/api/android/input", { device: "R5CX533P76L", action: "key_event", key: "back" });
    expect(android.keyEvent).toHaveBeenCalledWith("R5CX533P76L", "back");
  });

  it("wants a device and an input action; starting an emulator is not one", async () => {
    for (const body of [{ action: "tap", x: 1, y: 1 }, { device: "x" }, { device: "x", action: "start_emulator" }, { device: "x", action: "install_apk" }]) {
      expect((await post("/api/android/input", body)).status).toBe(400);
    }
    expect(android.tap).not.toHaveBeenCalled();
    expect(android.startEmulator).not.toHaveBeenCalled();
  });

  it("a handler's refusal comes back as the error", async () => {
    const r = await post("/api/android/input", { device: "x", action: "tap" });
    expect(r).toMatchObject({ status: 400, body: { ok: false, error: "'x' and 'y' are required for tap." } });
  });
});

describe("POST /api/android/emulator/start", () => {
  it("boots the agent's default AVD", async () => {
    const r = await post("/api/android/emulator/start", {});
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(android.startEmulator).toHaveBeenCalledWith("lax_default");
  });

  it("says why when it cannot", async () => {
    android.startEmulator.mockRejectedValueOnce(new Error("did not finish booting within 90s."));
    const r = await post("/api/android/emulator/start", {});
    expect(r.status).toBe(500);
    expect(String(r.body.error)).toContain("did not finish booting");
  });
});

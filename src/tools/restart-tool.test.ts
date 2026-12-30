// restart and apply_update report back in the chat they were asked from, which
// is always there: neither refuses because no messaging app is connected. They
// did until 2026-12-29, so asking from the phone or the desktop was refused.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bridge = vi.hoisted(() => ({ restartServer: vi.fn(() => true), relaunchApp: vi.fn(() => true) }));
vi.mock("../desktop-bridge.js", async (original) => ({
  ...await original<typeof import("../desktop-bridge.js")>(),
  desktopBridgeAvailable: () => true,
  desktopRestartServer: bridge.restartServer,
  desktopRelaunchApp: bridge.relaunchApp,
}));
const COMMIT = "a".repeat(40);
vi.mock("../update-service.js", () => ({
  checkForUpdate: vi.fn(),
  applyUpdateNow: vi.fn(async () => ({ ok: true, fromCommit: "aaaaaaa", toCommit: "bbbbbbb", detail: "" })),
  sourceCommit: async () => COMMIT,
}));
vi.mock("../canonical-loop/index.js", async (original) => ({ ...await original<typeof import("../canonical-loop/index.js")>(), listActiveCanonicalOps: () => [] }));

const { restart } = await import("./restart-tool.js");
const { applyUpdate } = await import("./update-tools.js");
const { _cancelPendingRestartForTest, RESTART_SETTLE_MS } = await import("../update-restart-gate.js");
const { _clearIdempotencyStoreForTests } = await import("./idempotency.js");
const { _resetRestartReportsForTest } = await import("../restart-notify.js");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-restart-tool-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  vi.useFakeTimers();
  _clearIdempotencyStoreForTests();
  _resetRestartReportsForTest();
});
afterEach(() => {
  _cancelPendingRestartForTest();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
const marker = () => JSON.parse(readFileSync(join(dir, "restart-notify.json"), "utf-8"));

describe.each([
  ["restart", restart, { commit: COMMIT }],
  ["apply_update", applyUpdate, { update: { from: "aaaaaaa", to: "bbbbbbb" } }],
])("%s with no messaging app connected", (_name, tool, facts) => {
  it.each([
    ["chat-phone-1", "in this chat", { channel: "chat", target: "chat-phone-1" }],
    ["tg-42", "on Telegram", { channel: "telegram", target: "42" }],
    ["cron-nightly-1", "in the inbox", { channel: "inbox", target: "owner" }],
  ])("asked from %s, goes ahead and says it is reported %s", async (sessionId, where, target) => {
    const r = await tool.execute({ _sessionId: sessionId });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain(`he app will report ${where} when it's back up`);
    expect(marker(), "on disk while the restart still waits").toMatchObject({ ...target, ...facts });
    vi.advanceTimersByTime(RESTART_SETTLE_MS);
    expect(marker()).toMatchObject({ ...target, ...facts });
  });

  it("promises no report when the request for one cannot be written down", async () => {
    mkdirSync(join(dir, "restart-notify.json"));
    const r = await tool.execute({ _sessionId: "chat-phone-1" });
    expect(r.isError).toBeFalsy();
    expect(r.content).not.toMatch(/will report/);
    expect(r.content).toMatch(/No report will follow when it's back up/);
  });

  it("asks for no messaging app in its description", () => {
    expect(tool.description).not.toMatch(/Telegram|WhatsApp|refused/i);
    expect(tool.description).toMatch(/reports in the chat you asked from/);
  });
});

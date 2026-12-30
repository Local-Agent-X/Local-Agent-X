// restart and apply_update used to end the app 4 s after they returned,
// whatever else was running. They now wait for the first moment no work is
// running (update-restart-gate.ts), and the back-up report's clock starts then.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ restartServer: vi.fn(), relaunchApp: vi.fn() }));
vi.mock("../desktop-bridge.js", () => ({
  desktopBridgeAvailable: () => true,
  desktopRestartServer: bridge.restartServer,
  desktopRelaunchApp: bridge.relaunchApp,
}));
const notice = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("../restart-notify.js", () => ({
  restartAndReport: (budgetMs: number, restart: () => boolean) => { notice.write(budgetMs); restart(); },
  askForRestartReport: () => "in this chat",
}));
vi.mock("../update-service.js", () => ({
  checkForUpdate: vi.fn(),
  applyUpdateNow: vi.fn(async () => ({ ok: true, fromCommit: "aaa", toCommit: "bbb" })),
  sourceCommit: async () => "aaa",
}));
const work = vi.hoisted(() => ({ ops: [] as Array<{ opId: string; state: string }> }));
vi.mock("../canonical-loop/index.js", () => ({ listActiveCanonicalOps: () => work.ops }));

const { restart } = await import("./restart-tool.js");
const { applyUpdate } = await import("./update-tools.js");
const { _cancelPendingRestartForTest, RESTART_POLL_MS, RESTART_SETTLE_MS } = await import("../update-restart-gate.js");
const { _clearIdempotencyStoreForTests } = await import("./idempotency.js");

beforeEach(() => {
  vi.useFakeTimers();
  bridge.restartServer.mockClear();
  bridge.relaunchApp.mockClear();
  notice.write.mockClear();
  work.ops = [];
  _clearIdempotencyStoreForTests();
});
afterEach(() => {
  _cancelPendingRestartForTest();
  vi.useRealTimers();
});

describe("a restart the agent asks for", () => {
  it("apply_update waits for another chat's turn, then relaunches and starts the report's clock", async () => {
    work.ops = [{ opId: "op-me", state: "running" }, { opId: "op-other-chat", state: "running" }];
    const r = await applyUpdate.execute({ _operationId: "op-me" });
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/once nothing else is running \(right now: 1 running task\)/);

    vi.advanceTimersByTime(RESTART_SETTLE_MS + RESTART_POLL_MS * 20);
    expect(bridge.relaunchApp).not.toHaveBeenCalled();
    expect(notice.write, "no report clock while it waits").not.toHaveBeenCalled();

    work.ops = [];
    vi.advanceTimersByTime(RESTART_POLL_MS);
    expect(bridge.relaunchApp).toHaveBeenCalledOnce();
    expect(notice.write).toHaveBeenCalledOnce();
  });

  it("restart says it goes now when only its own chat is running, and waits for that reply", async () => {
    work.ops = [{ opId: "op-me", state: "running" }];
    const r = await restart.execute({ _operationId: "op-me", reason: "pick up new code" });
    expect(r.content).toMatch(/^Restarting the server now to pick up new code/);
    vi.advanceTimersByTime(RESTART_SETTLE_MS);
    expect(bridge.restartServer, "its own turn is still finishing").not.toHaveBeenCalled();
    work.ops = [{ opId: "op-me", state: "succeeded" }];
    vi.advanceTimersByTime(RESTART_POLL_MS);
    expect(bridge.restartServer).toHaveBeenCalledOnce();
  });
});

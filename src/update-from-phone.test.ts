// The phone's update of this app: the desktop's own install and the desktop's own
// wait for running work, started by a press, and judged after the restart by the
// commit that really runs.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const box = vi.hoisted(() => ({
  bridge: true,
  relaunch: vi.fn(() => true),
  files: "aaaaaaaaaa",
  includes: null as boolean | null,
  check: {} as Record<string, unknown> | Promise<Record<string, unknown>>,
  checks: 0,
  apply: vi.fn(),
  ops: [] as Array<{ opId: string; state: string }>,
  commands: 0,
  notices: [] as string[],
  reports: [] as unknown[],
}));
vi.mock("./desktop-bridge.js", () => ({ desktopBridgeAvailable: () => box.bridge, desktopRelaunchApp: box.relaunch }));
vi.mock("./update-service.js", () => ({
  checkForUpdate: () => { box.checks++; return Promise.resolve(box.check); }, applyUpdateNow: box.apply,
  sourceCommit: async () => box.files, sourceIncludes: async () => box.includes,
}));
vi.mock("./canonical-loop/index.js", () => ({ listActiveCanonicalOps: () => box.ops }));
vi.mock("./tools/process-session.js", () => ({ commandsStillRunning: () => box.commands }));
vi.mock("./inbox/producers.js", () => ({ inboxUpdateFromPhone: (id: string) => { box.notices.push(id); } }));
vi.mock("./restart-notify.js", () => ({
  askForRestartReport: (_args: unknown, request: unknown) => { box.reports.push(request); return "in the inbox"; },
  restartAndReport: (_ms: number, restart: () => boolean) => { restart(); },
}));

const { getLaxDir } = await import("./lax-data-dir.js");
const progress = await import("./update-progress.js");
const gate = await import("./update-restart-gate.js");
const phone = await import("./update-from-phone.js");

const OLD = "aaaaaaaaaa";
const NEW = "bbbbbbbbbb";
const UP_TO_DATE = { updateAvailable: false, remoteVersion: "1.0.0", remoteCommit: "aaaaaaa" };
const AVAILABLE = { updateAvailable: true, remoteVersion: "1.0.0", remoteCommit: "bbbbbbb" };

/** The next process: what is in memory goes, the data dir and the files stay. */
const restarted = async (): Promise<void> => {
  gate._cancelPendingRestartForTest();
  phone._forgetPhoneUpdateForTest();
  await phone.notePhoneUpdateAtBoot();
};

beforeEach(async () => {
  Object.assign(box, { bridge: true, files: OLD, includes: null, check: AVAILABLE, ops: [], commands: 0, notices: [], reports: [] });
  box.relaunch.mockClear();
  box.apply.mockReset().mockImplementation(async () => { box.files = NEW; return { ok: true, fromCommit: "aaaaaaa", toCommit: "bbbbbbb", detail: "" }; });
  rmSync(join(getLaxDir(), "update-from-phone.json"), { force: true });
  rmSync(join(getLaxDir(), "update-interrupted.json"), { force: true });
  await restarted();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  progress.endUpdateProgress();
  gate._cancelPendingRestartForTest();
  vi.useRealTimers();
});

describe("what the phone reads", () => {
  it("names the running version and the one on offer", async () => {
    expect(await phone.phoneUpdateStatus()).toMatchObject({ state: "available", running: { commit: "aaaaaaa" }, next: { version: "1.0.0", commit: "bbbbbbb" } });
  });

  it("says up to date, and a check that failed in words without folders or keys", async () => {
    box.check = UP_TO_DATE;
    expect((await phone.phoneUpdateStatus()).state).toBe("current");
    box.check = { ...UP_TO_DATE, error: "fatal: could not read C:\\Users\\me\\secret\\repo" };
    const failed = await phone.phoneUpdateStatus();
    expect(failed.state).toBe("check-failed");
    expect(failed.reason).toContain("fatal: could not read");
    expect(JSON.stringify(failed)).not.toContain("secret");
  });

  it("a slow check is answered as still checking, and asked once", async () => {
    let answer: (check: Record<string, unknown>) => void = () => {};
    box.check = new Promise((resolve) => { answer = resolve; });
    box.checks = 0;
    const first = phone.phoneUpdateStatus();
    await vi.advanceTimersByTimeAsync(phone.CHECK_WAIT_MS);
    expect((await first).state).toBe("checking");
    const second = phone.phoneUpdateStatus();
    await vi.advanceTimersByTimeAsync(1);
    answer(AVAILABLE);
    expect((await second).state).toBe("available");
    expect(box.checks).toBe(1);
  });

  it("an update in the files is not the running version until the app restarts", async () => {
    box.check = UP_TO_DATE;
    box.files = NEW;
    expect(await phone.phoneUpdateStatus()).toMatchObject({ state: "installed", running: { commit: "aaaaaaa" } });
  });

  it("names the running work, and says when the desktop app around the code is too old", async () => {
    box.ops = [{ opId: "a", state: "running" }, { opId: "b", state: "paused" }];
    box.commands = 1;
    box.check = { ...UP_TO_DATE, nativeUpdateRequired: true };
    expect(await phone.phoneUpdateStatus()).toMatchObject({ work: { tasks: 1, commands: 1 }, shellOutdated: true });
  });
});

describe("starting it", () => {
  it("installs, leaves a notice, then relaunches once nothing is running", async () => {
    expect(phone.startUpdateFromPhone()).toBeNull();
    expect((await phone.phoneUpdateStatus()).state).toBe("installing");
    await phone._phoneInstallForTest();
    expect(box.notices).toHaveLength(1);
    expect(box.reports).toEqual([expect.objectContaining({ update: { from: "aaaaaaa", to: "bbbbbbb" } })]);
    expect(box.relaunch).not.toHaveBeenCalled();
    expect((await phone.phoneUpdateStatus()).state).toBe("restarting");
    vi.advanceTimersByTime(gate.RESTART_SETTLE_MS);
    expect(box.relaunch).toHaveBeenCalledOnce();
    expect((await phone.phoneUpdateStatus()).state).toBe("restarting");
  });

  it("two presses, or two phones, are one install and one restart", async () => {
    phone.startUpdateFromPhone();
    const first = (await phone.phoneUpdateStatus()).runId;
    phone.startUpdateFromPhone();
    await phone._phoneInstallForTest();
    phone.startUpdateFromPhone();
    await phone._phoneInstallForTest();
    expect((await phone.phoneUpdateStatus()).runId).toBe(first);
    expect(box.apply).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(gate.RESTART_SETTLE_MS + gate.RESTART_POLL_MS * 3);
    expect(box.relaunch).toHaveBeenCalledOnce();
  });

  it("starts nothing beside an install the computer started", async () => {
    progress.beginUpdateProgress("installing");
    phone.startUpdateFromPhone();
    expect(box.apply).not.toHaveBeenCalled();
    const status = await phone.phoneUpdateStatus();
    expect(status).toMatchObject({ state: "installing", progress: { stepNumber: 1 } });
    expect(status.runId).toBeUndefined();
  });

  it("is refused where nothing can open the app again, and the page says so", async () => {
    box.bridge = false;
    expect(phone.startUpdateFromPhone()).toBe(phone.NO_DESKTOP_APP);
    expect(box.apply).not.toHaveBeenCalled();
    expect((await phone.phoneUpdateStatus()).cannot).toBe(phone.NO_DESKTOP_APP);
  });

  it("a refused install restarts nothing and keeps the desktop's reason", async () => {
    box.apply.mockResolvedValue({ ok: false, held: true, fromCommit: "", toCommit: "", detail: "Local uncommitted changes to tracked files detected. Commit or stash before updating." });
    phone.startUpdateFromPhone();
    await phone._phoneInstallForTest();
    const status = await phone.phoneUpdateStatus();
    expect(status.last).toMatchObject({ result: "failed", reason: "Local uncommitted changes to tracked files detected. Commit or stash before updating." });
    expect(status.runId).toBeUndefined();
    expect(gate.pendingRestart()).toBeNull();
  });

  it("finds nothing newer: no restart, and not called updated", async () => {
    box.apply.mockResolvedValue({ ok: true, fromCommit: "aaaaaaa", toCommit: "aaaaaaa", detail: "Already up to date." });
    phone.startUpdateFromPhone();
    await phone._phoneInstallForTest();
    expect((await phone.phoneUpdateStatus()).last?.result).toBe("current");
    expect(gate.pendingRestart()).toBeNull();
  });

  it("one already in the files only needs the restart", async () => {
    box.check = UP_TO_DATE;
    box.files = NEW;
    phone.startUpdateFromPhone();
    await phone._phoneInstallForTest();
    expect(box.apply).not.toHaveBeenCalled();
    expect(gate.pendingRestart()).toBe("app");
  });
});

describe("running work", () => {
  const installOverWork = async (): Promise<void> => {
    box.ops = [{ opId: "chat", state: "running" }];
    phone.startUpdateFromPhone();
    await phone._phoneInstallForTest();
    vi.advanceTimersByTime(gate.RESTART_SETTLE_MS + gate.RESTART_POLL_MS * 20);
  };

  it("holds the restart for as long as it runs, by name", async () => {
    await installOverWork();
    expect(box.relaunch).not.toHaveBeenCalled();
    expect(await phone.phoneUpdateStatus()).toMatchObject({ state: "waiting", work: { tasks: 1, commands: 0 }, canCancel: true });
    box.ops = [];
    vi.advanceTimersByTime(gate.RESTART_POLL_MS);
    expect(box.relaunch).toHaveBeenCalledOnce();
  });

  it("is cut off only by Restart now", async () => {
    await installOverWork();
    expect(phone.restartNowFromPhone()).toBeNull();
    expect(box.relaunch).toHaveBeenCalledOnce();
    expect(phone.restartNowFromPhone()).toBe("No restart is waiting.");
    vi.advanceTimersByTime(gate.RESTART_POLL_MS * 5);
    expect(box.relaunch).toHaveBeenCalledOnce();
  });

  it("Cancel leaves the update installed, and it can be restarted into later", async () => {
    await installOverWork();
    expect(phone.cancelRestartFromPhone()).toBeNull();
    box.ops = [];
    box.check = UP_TO_DATE;
    vi.advanceTimersByTime(gate.RESTART_POLL_MS * 5);
    expect(box.relaunch).not.toHaveBeenCalled();
    expect((await phone.phoneUpdateStatus()).state).toBe("installed");
    phone.startUpdateFromPhone();
    await phone._phoneInstallForTest();
    vi.advanceTimersByTime(gate.RESTART_SETTLE_MS);
    expect(box.apply).toHaveBeenCalledOnce();
    expect(box.relaunch).toHaveBeenCalledOnce();
  });

  it("Cancel does not take away a restart someone else waits for too", async () => {
    await installOverWork();
    gate.restartWhenIdle({ kind: "app", restart: () => {} });
    expect((await phone.phoneUpdateStatus()).canCancel).toBe(false);
    expect(phone.cancelRestartFromPhone()).toContain("waiting for this restart too");
    expect(gate.pendingRestart()).toBe("app");
  });
});

describe("after the restart", () => {
  const install = async (): Promise<string> => {
    phone.startUpdateFromPhone();
    const id = (await phone.phoneUpdateStatus()).runId!;
    await phone._phoneInstallForTest();
    return id;
  };

  it("is updated when the new commit runs, under the id the phone knows", async () => {
    const before = (await phone.phoneUpdateStatus()).running;
    const id = await install();
    box.check = UP_TO_DATE;
    await restarted();
    const status = await phone.phoneUpdateStatus();
    expect(status.last).toEqual({ id, result: "updated" });
    expect(status.running).not.toEqual(before);
    expect(status.runId).toBeUndefined();
  });

  it("has failed when the old commit runs again", async () => {
    await install();
    box.files = OLD;
    await restarted();
    expect((await phone.phoneUpdateStatus()).last).toMatchObject({ result: "failed", reason: expect.stringContaining("undone") });
  });

  it("has failed when the app closed in the middle of the install", async () => {
    box.apply.mockReturnValue(new Promise(() => {}));
    phone.startUpdateFromPhone();
    await vi.waitFor(() => expect(box.apply).toHaveBeenCalled());
    await restarted();
    expect((await phone.phoneUpdateStatus()).last).toMatchObject({ result: "failed", reason: expect.stringContaining("closed before") });
  });

  it("says so when it can't tell, and never calls that updated", () => {
    const run = { from: OLD, to: NEW };
    expect(phone.judgePhoneUpdate(run, { commit: "", includes: null, undone: undefined }).result).toBe("unknown");
    expect(phone.judgePhoneUpdate(run, { commit: "cccccccccc", includes: false, undone: undefined }).result).toBe("unknown");
    expect(phone.judgePhoneUpdate({ from: OLD }, { commit: NEW, includes: null, undone: undefined }).result).toBe("unknown");
    // A checkout with commits of its own runs a merge that holds the update.
    expect(phone.judgePhoneUpdate(run, { commit: "cccccccccc", includes: true, undone: undefined }).result).toBe("updated");
    expect(phone.judgePhoneUpdate(run, { commit: "cccccccccc", includes: false, undone: NEW }).result).toBe("failed");
  });
});

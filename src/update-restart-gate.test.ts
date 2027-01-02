import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _cancelPendingRestartForTest, describeRunningWork, pendingRestart, restartWhenIdle,
  restartUnderWay, runningWork, RESTART_POLL_MS, RESTART_SETTLE_MS, type RunningWorkSources,
} from "./update-restart-gate.js";
import { whileInstalling } from "./update-progress.js";
import { commandsStillRunning, SESSIONS, type ProcessSession } from "./tools/process-session.js";

let ops: Array<{ opId: string; state: string }> = [];
let commands = 0;
const sources: RunningWorkSources = { ops: () => ops, commands: () => commands, scheduled: () => [] };

beforeEach(() => {
  vi.useFakeTimers();
  ops = [];
  commands = 0;
});
afterEach(() => {
  _cancelPendingRestartForTest();
  vi.useRealTimers();
});

describe("runningWork", () => {
  it("counts ops still queued or running, not one paused on an approval", () => {
    ops = [{ opId: "a", state: "running" }, { opId: "b", state: "queued" }, { opId: "c", state: "paused" }];
    commands = 1;
    expect(runningWork(undefined, sources)).toEqual({ tasks: 2, commands: 1 });
  });

  it("leaves out the asking op, for a count of the other work", () => {
    ops = [{ opId: "me", state: "running" }, { opId: "other", state: "running" }];
    expect(runningWork("me", sources).tasks).toBe(1);
  });

  it("says what it waits for in words", () => {
    expect(describeRunningWork({ tasks: 1, commands: 0 })).toBe("1 running task");
    expect(describeRunningWork({ tasks: 2, commands: 1 })).toBe("2 running tasks and 1 background command");
  });
});

describe("restartWhenIdle", () => {
  it("restarts after the settle delay when nothing is running", () => {
    const restart = vi.fn();
    restartWhenIdle({ kind: "app", restart, sources });
    vi.advanceTimersByTime(RESTART_SETTLE_MS - 1);
    expect(restart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(restart).toHaveBeenCalledOnce();
    expect(pendingRestart()).toBeNull();
  });

  // apply_update used to relaunch 4 s after it returned, cutting off another
  // chat's turn, a build, or a download moved to the background.
  it("waits while work runs and restarts the moment it ends", () => {
    ops = [{ opId: "build", state: "running" }];
    commands = 1;
    const restart = vi.fn();
    restartWhenIdle({ kind: "app", restart, sources });
    vi.advanceTimersByTime(RESTART_SETTLE_MS + RESTART_POLL_MS * 10);
    expect(restart).not.toHaveBeenCalled();
    ops = [];
    vi.advanceTimersByTime(RESTART_POLL_MS);
    expect(restart, "the command is still going").not.toHaveBeenCalled();
    commands = 0;
    vi.advanceTimersByTime(RESTART_POLL_MS);
    expect(restart).toHaveBeenCalledOnce();
  });

  it("never ends work on a timer, however long it runs", () => {
    ops = [{ opId: "long", state: "running" }];
    const restart = vi.fn();
    restartWhenIdle({ kind: "server", restart, sources });
    vi.advanceTimersByTime(6 * 60 * 60_000);
    expect(restart).not.toHaveBeenCalled();
    expect(pendingRestart()).toBe("server");
  });

  it("keeps one restart waiting, and a full relaunch outranks a server restart", () => {
    ops = [{ opId: "x", state: "running" }];
    const server = vi.fn();
    const app = vi.fn();
    expect(restartWhenIdle({ kind: "server", restart: server, sources }).joined).toBe(false);
    expect(restartWhenIdle({ kind: "app", restart: app, sources }).joined).toBe(true);
    expect(restartWhenIdle({ kind: "server", restart: server, sources }).joined).toBe(true);
    ops = [];
    vi.advanceTimersByTime(RESTART_SETTLE_MS);
    expect(app).toHaveBeenCalledOnce();
    expect(server).not.toHaveBeenCalled();
  });
});

describe("an update being installed", () => {
  it("holds a restart from its click to its end, and is named", async () => {
    const restart = vi.fn();
    restartWhenIdle({ kind: "app", restart, sources });
    let finish = (): void => {};
    const install = whileInstalling(() => new Promise<void>((resolve) => { finish = resolve; }));
    const work = runningWork(undefined, sources);
    expect(work).toEqual({ tasks: 0, commands: 0, installing: true });
    expect(describeRunningWork(work)).toBe("an update being installed");
    vi.advanceTimersByTime(RESTART_SETTLE_MS + RESTART_POLL_MS * 10);
    expect(restart).not.toHaveBeenCalled();
    finish();
    await install;
    vi.advanceTimersByTime(RESTART_POLL_MS);
    expect(restart).toHaveBeenCalledOnce();
  });
});

it("a restart handed over is over in time, though the clock was set back", () => {
  restartWhenIdle({ kind: "app", restart: () => {}, sources });
  vi.advanceTimersByTime(RESTART_SETTLE_MS);
  expect(restartUnderWay(60_000)).toBe("app");
  vi.setSystemTime(Date.now() - 24 * 60 * 60_000);
  vi.advanceTimersByTime(60_000);
  expect(restartUnderWay(60_000)).toBeNull();
});

describe("commandsStillRunning", () => {
  const session = (id: string, over: Partial<ProcessSession>): ProcessSession =>
    ({ sessionId: id, command: "x", pid: 1, child: null, startedAt: 0, exitedAt: null, exitCode: null, exitSignal: null,
      exited: Promise.resolve(), stdout: "", stderr: "", truncated: false, totalBytes: 0, ...over }) as ProcessSession;
  afterEach(() => { SESSIONS.delete("t-cmd"); SESSIONS.delete("t-dev"); SESSIONS.delete("t-done"); });

  it("counts a backgrounded command that has not ended, not a dev server or a finished one", () => {
    const before = commandsStillRunning();
    SESSIONS.set("t-cmd", session("t-cmd", { endsBy: Date.now() + 60_000 }));
    SESSIONS.set("t-dev", session("t-dev", {}));
    SESSIONS.set("t-done", session("t-done", { endsBy: Date.now() + 60_000, exitedAt: Date.now() }));
    expect(commandsStillRunning() - before).toBe(1);
  });
});

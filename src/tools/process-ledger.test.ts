// What survives a restart of the app: the record of its background commands,
// the answer a status call gets for one, and the notice to the chat that
// started it. A "run" here is the modules loaded afresh over the same data
// dir, which is what a new process is to them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";

vi.mock("./shell-proxy-env.js", () => ({ shellProxyEnv: async () => ({}), shellProxyEnvSync: () => ({}) }));
// Every "run" here is this one test process, which is alive. Whether the app
// process that wrote a record still runs is what the test says it is.
const earlierApp = vi.hoisted(() => ({ stillRuns: false, asked: [] as Array<[number, string | undefined]> }));
vi.mock("../persistence/process-incarnation.js", () => ({
  currentProcessIncarnation: () => `${process.pid}:started-then`,
  processAlive: (pid: number, incarnation?: string) => { earlierApp.asked.push([pid, incarnation]); return earlierApp.stillRuns; },
}));

const ledgerFile = (): string => join(getLaxDir(), "process-sessions.json");
const queueFile = (): string => join(getLaxDir(), "pending-notifications.json");

async function appRun() {
  vi.resetModules();
  return {
    ledger: await import("./process-ledger.js"),
    tools: await import("./process-tools-defs.js"),
    boot: await import("./cut-off-commands.js"),
    pending: await import("../ops/pending-notifications.js"),
  };
}

const GATE = "node gate.mjs check B-fd1edd";
const started = (minutesAgo: number) => Date.now() - minutesAgo * 60_000;

describe("a background command the app was cut off from", () => {
  beforeEach(() => {
    rmSync(ledgerFile(), { force: true });
    rmSync(queueFile(), { force: true });
    earlierApp.stillRuns = false;
    earlierApp.asked.length = 0;
  });

  it("a second app running over the same data is not a restart: the first one's commands are not cut off", async () => {
    const first = await appRun();
    first.ledger.recordStarted({ sessionId: "px-gate", command: GATE, startedBy: "chat-orchestrator", startedAt: started(21) });

    earlierApp.stillRuns = true;
    const second = await appRun();
    expect(second.boot.reportCutOffCommands()).toBe(0);
    expect(second.ledger.pastSession("px-gate")).toBeNull();
    expect(second.pending.drainPendingNotifications("chat-orchestrator")).toEqual([]);
    // Asked of the process the record names, by its pid and its start.
    expect(earlierApp.asked[0]).toEqual([process.pid, `${process.pid}:started-then`]);

    // Once that app is gone, the same record is a command that was cut off.
    earlierApp.stillRuns = false;
    expect((await appRun()).boot.reportCutOffCommands()).toBe(1);
  });

  it("is told to the chat that started it, once, with how long it had run", async () => {
    const before = await appRun();
    before.ledger.recordStarted({ sessionId: "px-gate", command: GATE, cwd: "C:/trees/chunk", startedBy: "chat-orchestrator", startedAt: started(21) });
    before.ledger.recordStoppedWithApp([{ sessionId: "px-gate", tail: "running suite 3 of 9", kept: false }]);

    const after = await appRun();
    expect(after.boot.reportCutOffCommands()).toBe(1);
    expect(after.boot.reportCutOffCommands()).toBe(0);
    const [notice] = after.pending.drainPendingNotifications("chat-orchestrator");
    expect(notice.cutOff?.sessionId).toBe("px-gate");
    const prompt = after.pending.formatNotificationsForSystemPrompt([notice]);
    expect(prompt).toContain("BACKGROUND COMMANDS CUT OFF BY A RESTART");
    expect(prompt).toContain(GATE);
    expect(prompt).toContain("px-gate");
    expect(prompt).toContain("21 min");
    expect(prompt).toMatch(/did not finish, and nothing started it again/);
    // Never the wording for finished work, which forbids running it again.
    expect(prompt).not.toMatch(/The work IS DONE|BACKGROUND COMPLETIONS/);
  });

  it("is still told when a second restart comes before the chat's next turn", async () => {
    const first = await appRun();
    first.ledger.recordStarted({ sessionId: "px-gate", command: GATE, startedBy: "chat-orchestrator", startedAt: started(21) });
    first.ledger.recordStoppedWithApp([{ sessionId: "px-gate", tail: "", kept: false }]);
    expect((await appRun()).boot.reportCutOffCommands()).toBe(1);

    const third = await appRun();
    expect(third.boot.reportCutOffCommands()).toBe(0);
    const told = third.pending.drainPendingNotifications("chat-orchestrator");
    expect(told.map((n) => n.cutOff?.sessionId)).toEqual(["px-gate"]);
    third.pending.settlePendingNotifications("chat-orchestrator", told);
    expect((await appRun()).pending.drainPendingNotifications("chat-orchestrator")).toEqual([]);
  });

  afterEach(() => { vi.useRealTimers(); });

  // On Windows a quit ends the server outright: no handler of its runs.
  it("killed outright, it is still told with how far it had got, from what was written while it ran", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 25, 5, 41) });
    const before = await appRun();
    let printed = "suite 1 ok";
    before.ledger.recordStarted({ sessionId: "px-gate", command: GATE, startedBy: "chat-orchestrator", startedAt: Date.now() }, () => printed);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    printed = "suite 1 ok\nsuite 2 ok\nrunning suite 3 of 9";
    await vi.advanceTimersByTimeAsync(60_000 + 5_000);

    const after = await appRun();
    expect(after.boot.reportCutOffCommands()).toBe(1);
    const prompt = after.pending.formatNotificationsForSystemPrompt(after.pending.drainPendingNotifications("chat-orchestrator"));
    expect(prompt).toMatch(/px-gate, cut off after 21 min/);
    const status = await after.tools.processStatusTool.execute({ session_id: "px-gate" });
    expect(status.content).toMatch(/stopped while this command was running, 21 min after it started/);
    expect(status.content).toContain("running suite 3 of 9");
  });

  it("stops writing progress once its sessions have ended", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 25, 5, 41) });
    const { ledger } = await appRun();
    const timersBefore = vi.getTimerCount();
    ledger.recordStarted({ sessionId: "px-quick", command: GATE, startedBy: "chat-a", startedAt: Date.now() }, () => "done");
    expect(vi.getTimerCount()).toBe(timersBefore + 1);
    ledger.recordExited("px-quick", { exitedAt: Date.now() + 1000, exitCode: 0, exitSignal: null, tail: "done" });
    await vi.advanceTimersByTimeAsync(ledger.LEDGER_EVERY_MS + 1);
    expect(vi.getTimerCount()).toBe(timersBefore);
    expect(ledger.pastSession("px-quick")?.record.lastSeenAt).toBeUndefined();
  });

  it("is found when the app was killed and could note nothing on its way out", async () => {
    const before = await appRun();
    before.ledger.recordStarted({ sessionId: "px-killed", command: GATE, startedBy: "chat-a", startedAt: started(5) });

    const after = await appRun();
    expect(after.ledger.pastSession("px-killed")?.outcome).toBe("cut-off");
    expect(after.boot.reportCutOffCommands()).toBe(1);
    const prompt = after.pending.formatNotificationsForSystemPrompt(after.pending.drainPendingNotifications("chat-a"));
    expect(prompt).toContain(GATE);
    // No duration is on record, so none is stated.
    expect(prompt).not.toMatch(/cut off after/);
  });

  it("answers a status call with what happened and the output it had printed", async () => {
    const before = await appRun();
    before.ledger.recordStarted({ sessionId: "px-gate", command: GATE, startedBy: "chat-a", startedAt: started(21) });
    before.ledger.recordStoppedWithApp([{ sessionId: "px-gate", tail: "suite 1 ok\nsuite 2 ok\nrunning suite 3 of 9", kept: false }]);

    const { tools } = await appRun();
    const status = await tools.processStatusTool.execute({ session_id: "px-gate", lines: 2 });
    expect(status.isError).toBeFalsy();
    expect(status.metadata).toMatchObject({ running: false, cut_off: true });
    expect(status.content).toMatch(/Local Agent X stopped while this command was running, 21 min after it started/);
    expect(status.content).toMatch(/did not finish and nothing started it again/);
    expect(status.content).toContain("suite 2 ok\nrunning suite 3 of 9");
    expect(status.content).not.toContain("suite 1 ok");
    expect(status.content).not.toMatch(/evicted/);

    const kill = await tools.processKillTool.execute({ session_id: "px-gate" });
    expect(kill.isError).toBeFalsy();
    expect(kill.content).toMatch(/not running, so there is nothing to kill/);
    const restart = await tools.processRestartTool.execute({ session_id: "px-gate" });
    expect(restart.isError).toBe(true);
    expect(restart.content).toContain(GATE);
    expect(restart.content).toMatch(/Nothing was stopped or started/);
  });

  it("a command that had ended before the restart is not reported as cut off, and its result is still readable", async () => {
    const before = await appRun();
    before.ledger.recordStarted({ sessionId: "px-done", command: GATE, startedBy: "chat-a", startedAt: started(30) });
    before.ledger.recordExited("px-done", { exitedAt: started(2), exitCode: 0, exitSignal: null, tail: "9 of 9 suites passed" });
    before.ledger.recordStoppedWithApp([]);

    const after = await appRun();
    expect(after.boot.reportCutOffCommands()).toBe(0);
    const status = await after.tools.processStatusTool.execute({ session_id: "px-done" });
    expect(status.metadata).toMatchObject({ running: false, exit_code: 0, from_record: true });
    expect(status.content).toContain("9 of 9 suites passed");
    expect(status.content).toMatch(/exit code 0, after running 28 min/);
  });

  it("a kept program is not reported: the app starts it again itself", async () => {
    const before = await appRun();
    before.ledger.recordStarted({ sessionId: "px-server", command: "node src/server/main.js", startedBy: "chat-a", startedAt: started(600) });
    before.ledger.recordKept("px-server");

    const after = await appRun();
    expect(after.boot.reportCutOffCommands()).toBe(0);
    const status = await after.tools.processStatusTool.execute({ session_id: "px-server" });
    expect(status.content).toMatch(/kept program, which Local Agent X starts again at each launch as a new session/);
  });

  it("a command no chat started is on record but told to no one", async () => {
    const before = await appRun();
    before.ledger.recordStarted({ sessionId: "px-own", command: "npm run dev", startedAt: started(3) });
    const after = await appRun();
    expect(after.boot.reportCutOffCommands()).toBe(0);
    expect(after.ledger.pastSession("px-own")?.outcome).toBe("cut-off");
  });

  it("an id there is no record of is said to be unknown, with no guess at why", async () => {
    const { tools } = await appRun();
    const status = await tools.processStatusTool.execute({ session_id: "px-never" });
    expect(status.isError).toBe(true);
    expect(status.content).toMatch(/no record of a session "px-never"/);
    expect(status.content).not.toMatch(/evicted/);
  });

  it("a ledger file that cannot be read stops nothing", async () => {
    writeFileSync(ledgerFile(), "{not json", "utf-8");
    const run = await appRun();
    expect(run.boot.reportCutOffCommands()).toBe(0);
    run.ledger.recordStarted({ sessionId: "px-new", command: GATE, startedBy: "chat-a", startedAt: Date.now() });
    expect((await appRun()).ledger.pastSession("px-new")?.outcome).toBe("cut-off");
  });
});

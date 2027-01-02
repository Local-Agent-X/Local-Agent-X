// A restart that waits for running work waits for scheduled jobs too, on the real
// scheduler: a "Run now" that waits for room was lost to it, though the phone had
// been told it was accepted, and a job cut off before its op existed was marked as
// having had its run.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-restart-scheduled-"));
const work = vi.hoisted(() => ({ ops: [] as Array<{ opId: string; state: string; sessionId: string | null }> }));
vi.mock("./canonical-loop/index.js", async (original) => ({ ...(await original<object>()), listActiveCanonicalOps: () => work.ops }));

const { CronService } = await import("./cron/cron-service.js");
const { registerCronRunner } = await import("./server/background-jobs/cron-runner.js");
const gate = await import("./update-restart-gate.js");
const { ProviderNotConnectedError } = await import("./agent-request/unattended-provider.js");
const { isHeld, startHeldJobs } = await import("./cron/held-jobs.js");

const MIN = 60_000;
let dir = "";
let cron: InstanceType<typeof CronService>;
let restart: ReturnType<typeof vi.fn<() => void>>;
/** Ends the run of the job with this name. */
let end: Record<string, () => void>;
/** Says which session that run's op is in, as the runner does. */
let runsIn: Record<string, (sessionId: string) => void>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-05T12:00:20Z"));
  dir = mkdtempSync(join(tmpdir(), "lax-restart-cron-"));
  [end, runsIn, work.ops, restart] = [{}, {}, [], vi.fn<() => void>()];
  cron = new CronService(dir);
  registerCronRunner({ cronService: cron } as never);
  cron.onExecute((id, _prompt, ctx) => new Promise((resolve) => {
    const { name } = cron.get(id)!;
    runsIn[name] = ctx.runsIn;
    end[name] = () => resolve("done");
  }));
});
afterEach(() => {
  gate._cancelPendingRestartForTest();
  cron.stop();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const make = (name: string, schedule = "0 9 6 1 *", opts = {}) => cron.create(name, schedule, "p", false, { tz: "UTC", ...opts });
const runNow = (job: ReturnType<typeof make>): void => { void cron.executeJob(job, { manual: true }); };
const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const askToRestart = (): void => { gate.restartWhenIdle({ kind: "app", restart }); };

it("waits for a Run now that waits for room, which then runs", async () => {
  cron.updateSettings({ maxConcurrent: 1 });
  runNow(make("Long"));
  const asked = make("Asked");
  runNow(asked);
  expect(cron.isWaiting(asked.id)).toBe(true);
  askToRestart();
  end.Long();
  await pass(30_000);
  expect(restart, "Asked still waits, and nothing runs").not.toHaveBeenCalled();
  expect(gate.runningWork().tasks).toBe(1);
  await pass(MIN);
  expect(cron.isRunning(asked.id)).toBe(true);
  end.Asked();
  await pass(gate.RESTART_POLL_MS);
  expect(asked.lastStatus).toBe("success");
  expect(restart).toHaveBeenCalledOnce();
});

it("waits for a job that is preparing, before it has an op, and a one-time one keeps its run", async () => {
  const once = make("Once", "1m", { once: true });
  cron.start();
  await pass(MIN);
  expect(cron.isRunning(once.id)).toBe(true);
  askToRestart();
  await pass(10 * MIN);
  expect(restart).not.toHaveBeenCalled();
  end.Once();
  await pass(gate.RESTART_POLL_MS);
  expect([once.lastStatus, once.finished]).toEqual(["success", true]);
  expect(restart).toHaveBeenCalledOnce();
});

it("does not wait for jobs that are only due, or owed a run from before", async () => {
  make("Hourly", "1h");
  make("Daily", "0 9 * * *");
  const missed = make("Missed", "30m");
  missed.intervalSince = new Date(Date.now() - 120 * MIN).toISOString();
  cron.start();
  expect(cron.runsUnderWay()).toEqual([]);
  expect(gate.isIdle(gate.runningWork())).toBe(true);
  askToRestart();
  await pass(gate.RESTART_SETTLE_MS);
  expect(restart).toHaveBeenCalledOnce();
});

it("does not wait for jobs held for an AI that is not connected, which keep their run over the restart", async () => {
  const held = [make("Hourly", "1h"), make("Once", "1m", { once: true })];
  const run = cron.executeHandler!;
  cron.onExecute(async () => { throw new ProviderNotConnectedError("anthropic"); });
  for (const job of held) await cron.executeJob(job, { manual: false });
  expect(held.map((job) => isHeld(cron, job))).toEqual([true, true]);
  expect([cron.runsUnderWay(), gate.runningWork().tasks, gate.workStamp()]).toEqual([[], 0, ""]);
  askToRestart();
  await pass(gate.RESTART_SETTLE_MS);
  expect(restart).toHaveBeenCalledOnce();
  cron.stop();

  cron = new CronService(dir);
  registerCronRunner({ cronService: cron } as never);
  cron.onExecute(run);
  const again = cron.list();
  expect(again.map((job) => isHeld(cron, job))).toEqual([true, true]);
  cron.start();
  await startHeldJobs(cron, async (job) => job.name === "Once");
  expect(gate.runningWork().tasks, "its one run is work like any other").toBe(1);
  end.Once();
  await pass(0);
  expect(again.find((job) => job.name === "Once")).toMatchObject({ lastStatus: "success", finished: true, enabled: false });
});

it("a wait for room that never comes ends, and holds nothing after", async () => {
  cron.updateSettings({ maxConcurrent: 1 });
  const long = make("Long");
  runNow(long);
  runNow(make("Asked"));
  expect(gate.runningWork().tasks).toBe(2);
  await pass(4 * MIN);
  expect(gate.runningWork().tasks, "only Long is left").toBe(1);
});

it("counts a run and its op once, as the same work from its wait to its end", async () => {
  cron.updateSettings({ maxConcurrent: 1 });
  runNow(make("Long"));
  const asked = make("Asked");
  runNow(asked);
  end.Long();
  await pass(0);
  askToRestart();
  const shown = gate.workStamp();
  await pass(MIN);
  work.ops = [{ opId: "op-asked", state: "running", sessionId: "cron-asked" }];
  runsIn.Asked("cron-asked");
  expect(gate.runningWork().tasks).toBe(1);
  expect(gate.runningWork("op-asked").tasks, "for the run itself, no other work").toBe(0);
  expect(gate.workStamp()).toBe(shown);
  work.ops = [];
  expect(gate.runningWork().tasks, "its report is being filed").toBe(1);
  end.Asked();
  await pass(0);
  runNow(asked);
  expect(gate.workStamp(), "another run of it was not shown").not.toBe(shown);
  expect(gate.restartNow(shown)).toBe("more");
});

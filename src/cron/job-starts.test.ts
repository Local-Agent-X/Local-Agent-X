// When a job starts, on the real service and a fake clock. A pause holds against
// every timer that could start the job: its schedule's, one left by a run that was
// going, a wait for other jobs, a retry, a catch-up. And a job nobody paused
// starts exactly when it did before those timers had one owner.
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listInbox } from "../inbox/index.js";
import { setHeartbeat, syncAgentJobSchedules } from "./agent-jobs.js";
import { CronService } from "./cron-service.js";
import type { CronJob, ExecuteResult } from "./cron-service-types.js";

const MIN = 60_000;
const START = new Date("2027-01-05T12:00:20Z").getTime();

let dataDir = "";
let cron: CronService;
/** Each start as "job@minutes after START". */
let started: string[] = [];
/** How long a job's runs take, in minutes; none: they end at once. */
let takes: Record<string, number> = {};
let outcome: () => ExecuteResult;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  dataDir = mkdtempSync(join(tmpdir(), "job-starts-"));
  cron = new CronService(dataDir);
  [started, takes] = [[], {}];
  outcome = () => ({ output: "ok", status: "success" });
  const run = async (id: string): Promise<ExecuteResult> => {
    const name = cron.get(id)!.name;
    started.push(`${name}@${(Date.now() - START) / MIN}`);
    if (takes[name]) await new Promise((resolve) => setTimeout(resolve, takes[name] * MIN));
    return outcome();
  };
  cron.onExecute(run);
  cron.onAgentJob((job) => run(job.id));
});
afterEach(() => {
  cron.stop();
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

const pass = (minutes: number): Promise<unknown> => vi.advanceTimersByTimeAsync(minutes * MIN);
const make = (name: string, schedule: string, opts = {}): CronJob => cron.create(name, schedule, "p", false, { tz: "UTC", ...opts });
const skips = (job: CronJob): (string | undefined)[] => cron.listHistory(job.id).filter((r) => r.status === "skipped").map((r) => r.errorMessage);

describe("a paused job does not start", () => {
  // Pause and Resume each way the app does them, then Pause again.
  it.each([
    ["toggle", (job: CronJob) => { cron.toggle(job.id); cron.toggle(job.id); }],
    ["an edit", (job: CronJob) => { cron.update(job.id, { enabled: false }); cron.update(job.id, { enabled: true }); }],
    ["an edit that leaves it on", (job: CronJob) => { cron.update(job.id, { prompt: "q" }); }],
  ])("after %s during its own run, which leaves it one timer", async (_how, change) => {
    takes = { a: 2 };
    const job = make("a", "*/5 * * * 2");
    await pass(6); // runs from 5 to 7
    change(job);
    await pass(9);
    expect(started).toEqual(["a@5", "a@10", "a@15"]);
    expect(skips(job)).toEqual([]);
    await pass(3);
    cron.toggle(job.id);
    await pass(60);
    expect(started).toHaveLength(3);
  });

  it("nor while scheduled jobs are off, whatever is resumed, edited or finishes then", async () => {
    takes = { a: 2 };
    const job = make("a", "*/5 * * * 2");
    const every = make("b", "5m");
    await pass(6);
    cron.updateSettings({ enabled: false });
    for (const { id } of [job, every]) {
      cron.toggle(id);
      cron.toggle(id);
      cron.update(id, { prompt: "q" });
    }
    await pass(60);
    expect(started).toEqual(["a@5", "b@5"]);
    expect(cron.getNextRunAt(job)).toBeNull();
    cron.updateSettings({ enabled: true });
    await pass(5);
    expect(started.slice(2)).toEqual(["a@67", "a@70", "b@71"]); // the first catches up what was missed
  });

  it.each([
    ["paused", (id: string) => cron.toggle(id), "paused before it could start"],
    ["switched off with every other", () => cron.updateSettings({ enabled: false }), "scheduled jobs were switched off before it could start"],
  ])("when it waits for other jobs and is %s, and its history says so", async (_how, stop, why) => {
    cron.updateSettings({ maxConcurrent: 1 });
    takes = { long: 2 };
    const long = make("long", "0 0 1 1 *");
    const job = make("a", "*/5 * * * 2");
    await pass(4);
    void cron.executeJob(long, { manual: true });
    await pass(1);
    expect(cron.isWaiting(job.id)).toBe(true);
    stop(job.id);
    expect(cron.isWaiting(job.id)).toBe(false);
    await pass(60);
    expect(started).toEqual(["long@4"]);
    expect(skips(job)).toEqual([why]);
  });

  it("when it is paused between a failure and the retry, even if resumed before it was due", async () => {
    outcome = () => { throw new Error("no network"); };
    const job = make("a", "5 12 * * *");
    await pass(5.1);
    expect(started).toHaveLength(1);
    cron.toggle(job.id);
    cron.toggle(job.id);
    await pass(30);
    expect(started).toHaveLength(1);
  });

  it("when jobs.json, changed by a sync, pauses it or no longer has it", async () => {
    const [a, b, c] = ["a", "b", "c"].map((name) => make(name, "5m"));
    const file = join(dataDir, "cron", "jobs.json");
    const jobs = (JSON.parse(readFileSync(file, "utf-8")) as CronJob[]).filter((j) => j.id !== b.id).map((j) => (j.id === a.id ? { ...j, enabled: false } : j));
    writeFileSync(file, JSON.stringify(jobs));
    utimesSync(file, new Date(START + 3600_000), new Date(START + 3600_000));
    await pass(1);
    expect(cron.list()).toHaveLength(2);
    await pass(4);
    expect(started).toEqual(["c@5"]);
    expect(cron.get(c.id)?.lastStatus).toBe("success"); // kept on the job as it was read again
  });
});

describe("Run now", () => {
  it("while the limit is full waits once however often it is pressed, and runs once", async () => {
    cron.updateSettings({ maxConcurrent: 1 });
    takes = { long: 1.5 };
    const [long, job] = [make("long", "0 0 1 1 *"), make("a", "0 0 1 1 *")];
    void cron.executeJob(long, { manual: true });
    for (let i = 0; i < 3; i += 1) void cron.executeJob(job, { manual: true });
    await pass(30);
    expect(started).toEqual(["long@0", "a@2"]);
    expect(cron.listHistory(job.id)).toHaveLength(1);
  });

  it("is dropped once after three minutes, and the history says why", async () => {
    cron.updateSettings({ maxConcurrent: 1 });
    takes = { long: 60 };
    const [long, job] = [make("long", "0 0 1 1 *"), make("a", "0 0 1 1 *")];
    void cron.executeJob(long, { manual: true });
    void cron.executeJob(job, { manual: true });
    await pass(2.9);
    void cron.executeJob(job, { manual: true });
    expect([cron.isWaiting(job.id), skips(job)]).toEqual([true, []]);
    await pass(0.2);
    expect([cron.isWaiting(job.id), skips(job)]).toEqual([false, ["other jobs were still running after 3 minutes, and 1 may run at once"]]);
    await pass(30);
    expect(started).toEqual(["long@0"]);
  });

  it("pressed once there is room takes the waiting run with it, and ends a one-time job whose schedule that was", async () => {
    cron.updateSettings({ maxConcurrent: 1 });
    takes = { long: 1.2 };
    const long = make("long", "0 0 1 1 *");
    const once = make("once", "1 12 5 1 *", { once: true });
    await pass(0.5);
    void cron.executeJob(long, { manual: true });
    await pass(1.3);
    expect(cron.isWaiting(once.id)).toBe(true);
    await cron.executeJob(once, { manual: true });
    await pass(30);
    expect(started.filter((s) => s.startsWith("once"))).toHaveLength(1);
    expect(cron.get(once.id)).toMatchObject({ enabled: false, finished: true });
  });

  it("starts a paused job, and one while scheduled jobs are off", async () => {
    const job = make("a", "5m");
    cron.toggle(job.id);
    cron.updateSettings({ enabled: false });
    await cron.executeJob(job, { manual: true });
    expect(started).toEqual(["a@0"]);
  });
});

describe("what switched a job off is recorded", () => {
  const failFiveTimes = async (job: CronJob): Promise<void> => {
    outcome = () => ({ output: "", status: "failed", errorMessage: "no" });
    for (let i = 0; i < 5; i += 1) await cron.executeJob(job, { manual: true });
    outcome = () => ({ output: "ok", status: "success" });
  };

  it("failures, whatever the limit becomes, until it is resumed either way with none counted", async () => {
    for (const resume of [(id: string) => cron.toggle(id), (id: string) => cron.update(id, { enabled: true })]) {
      const job = make(`f${started.length}`, "5m");
      await failFiveTimes(job);
      cron.updateSettings({ maxConsecutiveFailures: 9 });
      expect(job).toMatchObject({ enabled: false, pausedAfterFailures: 5 });
      resume(job.id);
      expect([job.enabled, job.pausedAfterFailures, job.consecutiveFailures]).toEqual([true, undefined, 0]);
      cron.updateSettings({ maxConsecutiveFailures: 5 });
    }
  });

  it("not failures when the user paused it after as many", async () => {
    cron.updateSettings({ maxConsecutiveFailures: 0 });
    const job = make("a", "5m");
    await failFiveTimes(job);
    cron.updateSettings({ maxConsecutiveFailures: 5 });
    cron.toggle(job.id);
    expect(job.pausedAfterFailures).toBeUndefined();
  });

  it("an agent's job tells its agent, and the agent's own Resume counts no failures", async () => {
    const told = vi.fn();
    cron.onAgentJobPaused(told);
    const mail = { jobId: "job-0000aaaa", name: "Mail", purpose: "p", schedule: "5m" };
    await syncAgentJobSchedules(cron, "tpl-steve", [mail]);
    const [job] = cron.list();
    await failFiveTimes(job);
    expect(told.mock.calls).toEqual([[{ agentId: "tpl-steve", jobId: mail.jobId, paused: true }]]);
    await syncAgentJobSchedules(cron, "tpl-steve", [mail]);
    expect(job).toMatchObject({ enabled: true, consecutiveFailures: 0 });
  });

  it("its one run, until it is given another time", async () => {
    const job = make("once", "1 12 5 1 *", { once: true });
    await pass(1);
    expect(job).toMatchObject({ enabled: false, finished: true });
    cron.update(job.id, { schedule: "0 9 6 1 *" });
    expect(job.finished).toBe(false);
    cron.toggle(job.id);
    await pass(24 * 60);
    expect(started).toEqual(["once@1", "once@1260"]);
    expect(job.finished).toBe(true);
  });
});

it("a teammate's heartbeat paused on its schedule stays paused when the roster is edited", async () => {
  const member = { projectId: "p", agentId: "t", task: "check in", schedule: "5m", enabled: true };
  await setHeartbeat(cron, member);
  const [job] = cron.list();
  cron.toggle(job.id);
  await setHeartbeat(cron, { ...member, schedule: "10m" });
  expect(job).toMatchObject({ enabled: false, schedule: "10m" });
  await pass(60);
  expect(started).toEqual([]);
});

it("an interval's next run is its timer's, also after the clock jumped as a sleep makes it", async () => {
  const job = make("a", "30m");
  await pass(10);
  vi.setSystemTime(Date.now() + 47 * MIN); // the wall clock moved, and the timer's did not
  const due = new Date(cron.getNextRunAt(job)!).getTime();
  expect(due - Date.now()).toBe(20 * MIN);
  const at: number[] = [];
  vi.spyOn(cron, "executeJob").mockImplementation(async () => { at.push(Date.now()); });
  await pass(50);
  expect(at).toEqual([due, due + 30 * MIN]);
});

/** Put `jobs` in jobs.json the way a sync does: the file replaced under the running service. */
const sync = (change: (job: CronJob) => CronJob): void => {
  const file = join(dataDir, "cron", "jobs.json");
  writeFileSync(file, JSON.stringify((JSON.parse(readFileSync(file, "utf-8")) as CronJob[]).map(change)));
  utimesSync(file, new Date(Date.now() + 3600_000), new Date(Date.now() + 3600_000));
};

it("an interval longer than one timer can wait runs when it is due, and says when that is", async () => {
  const job = make("month", "30d");
  const day = 24 * 60;
  await pass(25 * day);
  expect(started).toEqual([]);
  expect(Date.parse(cron.getNextRunAt(job)!)).toBe(START + 30 * day * MIN);
  await pass(40 * day);
  expect(started).toEqual([`month@${30 * day}`, `month@${60 * day}`]);
  cron.toggle(job.id);
  await pass(40 * day);
  expect(started).toHaveLength(2);
});

describe("a run that was missed is caught up once", () => {
  it("and not when the run going as settings are saved was that one", async () => {
    takes = { a: 0.5, b: 4 };
    make("a", "5 12 * * *");
    make("b", "5 12 * * *");
    await pass(5.2);
    cron.updateSettings({ maxConcurrent: 9 });
    await pass(60);
    expect(started).toEqual(["a@5", "b@5"]);
    expect(cron.list().flatMap(skips)).toEqual([]);
  });

  it("nor when it was made, in seconds, just before", async () => {
    make("a", "5 12 * * *");
    await pass(5.1);
    vi.setSystemTime(Date.now() + 70_000); // the next minute, and later in it than the run ended in its own
    cron.updateSettings({ maxConcurrent: 9 });
    await pass(60);
    expect(started).toHaveLength(1);
  });

  it("but when nothing ran it, it is, and a failure of that is tried again", async () => {
    make("a", "5 12 * * *");
    cron.updateSettings({ enabled: false });
    await pass(20);
    outcome = () => { throw new Error("no network"); };
    cron.updateSettings({ enabled: true });
    await pass(1);
    expect(started).toEqual(["a@21"]);
    await pass(5);
    expect(started.length).toBeGreaterThan(1);
  });
});

describe("one-time jobs that ended before that was recorded", () => {
  it("are marked from their history as they are loaded, once", async () => {
    const at = (name: string, schedule = "1 12 5 1 *"): CronJob => make(name, schedule, { once: true });
    const [ran, moved, paused, byHand, every] = [at("ran"), at("moved"), at("paused", "0 9 6 11 *"), at("byHand", "0 9 6 11 *"), at("every", "1m")];
    await cron.executeJob(byHand, { manual: true });
    for (const job of [paused, byHand]) cron.toggle(job.id);
    await pass(2);
    cron.update(moved.id, { schedule: "0 9 7 11 *" });
    sync(({ finished: _unrecorded, ...job }) => job);
    const names = (): string[] => cron.list().filter((job) => job.finished).map((job) => job.name).sort();
    expect(names()).toEqual(["every", "ran"]);
    expect([every, ran].map(({ id }) => cron.get(id)?.enabled)).toEqual([false, false]);
    cron.update(ran.id, { schedule: "0 9 8 11 *" }); // given another day: what ran before is not that
    sync((job) => job);
    expect(names()).toEqual(["every"]);
  });
});

describe("a sync that replaces jobs.json during a run", () => {
  it("does not lose the pause after the fifth failure", async () => {
    const job = make("a", "5m");
    takes = { a: 1 };
    outcome = () => ({ output: "", status: "failed", errorMessage: "no" });
    await pass(25.5);
    sync((synced) => ({ ...synced, consecutiveFailures: 0 }));
    cron.list(); // reads it again
    await pass(60);
    expect(started).toHaveLength(5);
    expect(cron.get(job.id)).toMatchObject({ enabled: false, pausedAfterFailures: 5 });
    expect((JSON.parse(readFileSync(join(dataDir, "cron", "jobs.json"), "utf-8")) as CronJob[])[0].enabled).toBe(false);
  });

  it.each([["", true], [", also where the synced one is paused", false]])("nor that a one-time job has had its run%s", async (_how, enabled) => {
    const job = make("once", "1 12 5 1 *", { once: true });
    takes = { once: 1 };
    await pass(1.5);
    sync((synced) => ({ ...synced, enabled }));
    cron.list();
    await pass(5);
    expect(cron.get(job.id)).toMatchObject({ enabled: false, finished: true, lastStatus: "success" });
  });
});

it("failures that pause a job are told once in the inbox, until it is resumed or deleted", async () => {
  const notices = () => listInbox().items.filter((item) => item.title.includes('"Backup" is paused'));
  const open = () => notices().filter((item) => !item.resolvedAt);
  const job = make("Backup", "5m");
  outcome = () => ({ output: "", status: "failed", errorMessage: "disk full" });
  await pass(60);
  expect(open()).toHaveLength(1);
  expect(open()[0]).toMatchObject({ kind: "notice", title: 'Scheduled job "Backup" is paused', needsYou: true });
  expect(open()[0].body).toMatch(/failed 5 times in a row.*disk full[^]*Resume it on the Missions page/);
  cron.toggle(job.id);
  expect(open()).toEqual([]);
  await pass(60);
  expect(open()).toHaveLength(1);
  await cron.delete(job.id);
  expect(open()).toEqual([]);
});

// Measured on the service as it was before job-starts.ts.
it("a job nobody paused starts when it always did: runs that overlap, wait, fail and are edited included", async () => {
  cron.updateSettings({ maxConcurrent: 2 });
  takes = { slow: 7, long: 11 };
  make("every", "5m");
  make("slow", "*/5 * * * 2");
  make("long", "3,33 * * * *");
  const edited = make("edited", "10m");
  await pass(12);
  cron.update(edited.id, { prompt: "q" });
  await pass(28);
  expect(started).toEqual([
    "long@3", "every@5", "slow@5", "every@12", "edited@12", "every@15", "slow@15", "every@20", "edited@22", "every@25",
    "slow@25", "every@30", "edited@32", "long@33", "every@35", "slow@35",
  ]);
});

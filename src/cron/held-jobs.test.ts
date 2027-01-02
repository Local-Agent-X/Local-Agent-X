// A job whose provider is not connected did not fail: it is held, the user is told once, and
// it runs once when that provider is connected, over a restart too.
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderNotConnectedError } from "../agent-request/unattended-provider.js";
import { renewalFailed, renewalStarts } from "../auth/renewal-outcome.js";
import { runsAsUsersTry } from "../auth/users-try.test-helper.js";
import { inboxStore } from "../inbox/index.js";
import { copyToSync } from "../sync/push-files.js";
import { DEFAULT_CONFIG } from "../sync/constants.js";
import { pullCronJobs } from "../sync/pull-files/pull-misc.js";
import { CronService } from "./cron-service.js";
import { isHeld, startHeldJobs } from "./held-jobs.js";

const MINUTE = 60_000;
let dir: string;
let connected: Set<string>;
let ran: string[];
let attempts: number;
let services: CronService[];

/** The app, started on what is on disk. A job runs on its own provider, else on the selected one. */
function app(selected = "anthropic"): CronService {
  const svc = new CronService(dir);
  const run = async (id: string) => {
    attempts++;
    const provider = svc.get(id)!.provider || selected;
    if (!connected.has(provider)) throw new ProviderNotConnectedError(provider);
    ran.push(id);
    return { output: "Done.", status: "success" as const };
  };
  svc.onExecute(run);
  svc.onAgentJob((job) => run(job.id));
  services.push(svc);
  svc.start();
  return svc;
}
const pass = (svc: CronService) => startHeldJobs(svc, async (job) => connected.has(job.provider || "anthropic"));
const isHeldNow = (svc: CronService, id: string) => isHeld(svc, svc.get(id)!);
const HOUR = 60 * MINUTE;
/** A job due once a day at 9:05, held since then. */
async function heldDaily(svc: CronService, opts = {}): Promise<string> {
  const { id } = svc.create("News", "5 9 * * *", "Do it.", false, opts);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(isHeldNow(svc, id)).toBe(true);
  return id;
}
const notices = () => inboxStore().list();

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2027-01-04T09:00:00") });
  dir = mkdtempSync(join(tmpdir(), "lax-held-jobs-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  connected = new Set();
  ran = [];
  attempts = 0;
  services = [];
});
afterEach(() => {
  for (const svc of services) svc.stop();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  renewalStarts("anthropic");
  rmSync(dir, { recursive: true, force: true });
});

describe("a job whose provider is not connected", () => {
  it.each(["a mission", "an agent's job"])("%s: stays on however often it was due, says so once, and catches up with one run", async (kind) => {
    const svc = app();
    const { id } = svc.create("News", "2h", "Do it.", false, kind === "a mission" ? {} : { agent: { agentId: "a", jobId: "j" } });
    await vi.advanceTimersByTimeAsync(5 * 60 * MINUTE);
    expect(svc.get(id)).toMatchObject({ enabled: true, consecutiveFailures: 0, lastStatus: "skipped" });
    expect(isHeldNow(svc, id)).toBe(true);
    expect(svc.listHistory(id)).toHaveLength(1);
    expect(attempts).toBe(1);
    expect(notices().map((n) => n.title)).toEqual([expect.stringMatching(/isn't connected, so its work is waiting$/)]);

    await vi.advanceTimersByTimeAsync(90 * MINUTE); // half an hour into its two
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    await pass(svc);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(ran).toEqual([id]);
    expect(isHeldNow(svc, id)).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(ran).toEqual([id, id]); // its schedule again
  });

  it("a one-time job is not used up: it runs once connected, after a restart too, and is then off", async () => {
    const first = app();
    const { id } = first.create("Report", "5 9 4 1 *", "Do it.", false, { once: true });
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(first.get(id)).toMatchObject({ enabled: true, lastStatus: "skipped" });
    first.stop();

    connected.add("anthropic");
    const second = app();
    await pass(second);
    await vi.advanceTimersByTimeAsync(10 * MINUTE); // past the start's own catching up
    await pass(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([id]);
    expect(second.get(id)).toMatchObject({ enabled: false, lastStatus: "success" });
  });

  it("runs when the user gave it a provider that is connected, and on no other", async () => {
    const svc = app();
    const { id } = svc.create("News", "24h", "Do it.");
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    connected.add("xai");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1); // not even tried
    svc.update(id, { provider: "xai" });
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([id]);
  });

  it.each<[string, (svc: CronService, id: string) => void]>([
    ["paused and resumed", (svc, id) => { svc.toggle(id); svc.toggle(id); }],
    ["switched off and on by an edit", (svc, id) => { svc.update(id, { enabled: false }); svc.update(id, { enabled: true }); }],
    ["given another time, even back again", (svc, id) => { svc.update(id, { schedule: "5 20 * * *" }); svc.update(id, { schedule: "5 9 * * *" }); }],
    ["given another time zone", (svc, id) => { svc.update(id, { tz: "Asia/Tokyo" }); }],
  ])("is owed nothing once %s", async (_what, change) => {
    const svc = app();
    const id = await heldDaily(svc);
    connected.add("anthropic");
    change(svc, id);
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
  });

  it("an edit that leaves its time alone leaves it its run", async () => {
    const svc = app();
    const id = await heldDaily(svc);
    connected.add("anthropic");
    svc.update(id, { prompt: "Do it well.", schedule: "5 9 * * *" });
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([id]);
  });

  it("leaves it to its next run when that is within the hour", async () => {
    const svc = app();
    const id = await heldDaily(svc);
    await vi.advanceTimersByTimeAsync(23 * HOUR); // 08:10 the next day
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
    expect(isHeldNow(svc, id)).toBe(false);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(ran).toEqual([id]);
  });

  it("reads when a fixed interval is next due off its own timer", async () => {
    const svc = app();
    const { id } = svc.create("News", "3h", "Do it.");
    await vi.advanceTimersByTimeAsync(5 * HOUR + 30 * MINUTE);
    expect(svc.getNextRunAt(svc.get(id)!)).toBe(new Date("2027-01-04T15:00:00").toISOString());
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
  });

  it("a one-time job over a day late does not run by itself: the inbox offers Run now", async () => {
    const svc = app();
    const { id } = svc.create("Report", "5 9 4 1 *", "Do it.", false, { once: true });
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    await pass(svc);
    expect(isHeldNow(svc, id)).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(ran).toEqual([]);
    expect(svc.get(id)).toMatchObject({ enabled: false, finished: true }); // for the phone and a sync too
    const missed = () => notices().find((n) => n.key === `cron-missed:${id}`)!;
    expect(missed()).toMatchObject({ needsYou: true, actions: [{ id: "run-now", label: "Run now" }] });

    // Its Run now, with the provider gone again: offered once more, with why.
    connected.clear();
    inboxStore().resolve(missed().id);
    await svc.executeJob(svc.get(id)!, { manual: true });
    expect(missed().resolvedAt).toBeUndefined();
    expect(missed().body).toContain("isn't connected");
  });

  it.each([false, true])("is not repeated when the app stopped while it ran (one-time: %s)", async (once) => {
    const first = app();
    const id = await heldDaily(first, { once });
    connected.add("anthropic");
    first.onExecute(() => { ran.push(id); return new Promise(() => {}); });
    await pass(first);
    await pass(first); // still running: nothing to settle
    expect(first.get(id)!.lastStatus).toBe("skipped");
    first.stop();

    const second = app();
    await pass(second);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await pass(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([id]);
    expect(second.get(id)).toMatchObject({ enabled: !once, lastStatus: "error" });
    const told = notices().filter((n) => n.key?.endsWith(id));
    expect(told.map((n) => n.key)).toEqual([`${once ? "cron-missed" : "cron-failed"}:${id}`]);
    expect(told[0]).toMatchObject({ needsYou: true, body: expect.stringContaining("stopped while this was running") });
    expect(second.listHistory(id)[0]).toMatchObject({ status: "error", errorMessage: expect.stringContaining("stopped while this was running") });
  });

  it.each<[string, (svc: CronService, id: string) => void]>([
    ["scheduled jobs were switched off", (svc) => { svc.updateSettings({ enabled: false }); }],
    ["the job was paused", (svc, id) => { svc.toggle(id); }],
  ])("does not start when %s while its provider was asked about", async (_what, change) => {
    const svc = app();
    const id = await heldDaily(svc);
    connected.add("anthropic");
    await startHeldJobs(svc, async () => { change(svc, id); return true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
  });

  const LOST = "Scheduled jobs that were waiting may not catch up";
  it.each<[string, (text: string, id: string) => string]>([
    ["cut short", (text) => text.slice(0, -20)],
    ["emptied", () => ""],
    ["with a hold that makes no sense", (_text, id) => JSON.stringify({ holds: { [id]: { provider: 1 } } })],
  ])("a record %s: the user is told once which jobs it was about", async (_what, damage) => {
    const svc = app();
    const id = await heldDaily(svc);
    const other = svc.create("Other", "5 20 * * *", "Do it.");
    const file = join(dir, "held-jobs.json");
    writeFileSync(file, damage(readFileSync(file, "utf-8"), id));
    for (let i = 0; i < 3; i++) { await pass(svc); await vi.advanceTimersByTimeAsync(MINUTE); }
    const told = notices().filter((n) => n.title === LOST);
    expect(told).toHaveLength(1);
    expect(told[0].body).toContain("News");
    expect(told[0].body).not.toContain(other.name);
    await vi.advanceTimersByTimeAsync(24 * HOUR); // both keep their schedules
    expect(attempts).toBe(3);
  });

  it("the holds that can be read are kept when another one cannot", async () => {
    const svc = app();
    const id = await heldDaily(svc);
    const file = join(dir, "held-jobs.json");
    const { holds } = JSON.parse(readFileSync(file, "utf-8")) as { holds: object };
    writeFileSync(file, JSON.stringify({ holds: { ...holds, gone: null } }));
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([id]);
    expect(notices().filter((n) => n.title === LOST)).toHaveLength(1);
  });

  it("stays held when its one run still found no sign-in", async () => {
    const svc = app();
    const id = await heldDaily(svc);
    await startHeldJobs(svc, async () => true);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(2);
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([id]);
  });

  it("the hold is this computer's: sync neither sends it nor ends it", async () => {
    const svc = app();
    const id = await heldDaily(svc);
    const repo = join(dir, "sync-repo");
    mkdirSync(repo);
    await copyToSync(dir, repo, { ...DEFAULT_CONFIG, syncProtocols: false, syncSessions: false, syncCronJobs: true });
    expect(readFileSync(join(repo, "cron", "jobs.json"), "utf-8")).not.toMatch(/held|"since"/);
    expect(existsSync(join(repo, "held-jobs.json")) || existsSync(join(repo, "cron", "held-jobs.json"))).toBe(false);
    pullCronJobs(dir, repo, { ...DEFAULT_CONFIG, syncCronJobs: true });
    expect(isHeldNow(svc, id)).toBe(true);
  });

  it("a job another computer ran meanwhile is owed nothing here", async () => {
    const svc = app();
    const id = await heldDaily(svc);
    svc.get(id)!.lastSuccessAt = new Date().toISOString();
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
  });

  it("starts no more at once than may run, and the next pass takes the rest", async () => {
    const svc = app();
    svc.updateSettings({ maxConcurrent: 1 });
    const ids = ["a", "b"].map((name) => svc.create(name, "24h", "Do it.").id);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE + 5 * MINUTE);
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toHaveLength(1);
    await pass(svc);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect([...ran].sort()).toEqual([...ids].sort());
  });
});

it("Run now answers why it did not run, counts nothing and holds nothing", async () => {
  const svc = app();
  const job = svc.create("News", "24h", "Do it.");
  await svc.executeJob(job, { manual: true });
  expect(svc.get(job.id)).toMatchObject({ lastStatus: "error", consecutiveFailures: 0, lastErrorMessage: expect.stringContaining("isn't connected") });
  expect(isHeldNow(svc, job.id)).toBe(false);
  expect(svc.listHistory(job.id)).toHaveLength(1);
});

it.each([true, false])("only a Run now is the user's own try, which waits for no renewal (%s)", async (manual) => {
  const svc = app();
  const job = svc.create("News", "24h", "Do it.");
  let isTheirs: boolean | undefined;
  svc.onExecute(async () => { isTheirs = await runsAsUsersTry(); return "Done."; });
  await svc.executeJob(job, { manual });
  expect(isTheirs).toBe(manual);
});

it("a held one-time job the user ran by hand is done", async () => {
  const svc = app();
  const { id } = svc.create("Report", "5 9 4 1 *", "Do it.", false, { once: true });
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  connected.add("anthropic");
  await svc.executeJob(svc.get(id)!, { manual: true });
  await pass(svc);
  await vi.advanceTimersByTimeAsync(0);
  expect(ran).toEqual([id]);
  expect(svc.get(id)!.enabled).toBe(false);
});

it.each([false, true])("quitting during a Run now of a held job does not run it again (one-time: %s)", async (once) => {
  const first = app();
  const id = await heldDaily(first, { once });
  connected.add("anthropic");
  first.onExecute(() => { ran.push(id); return new Promise(() => {}); });
  void first.executeJob(first.get(id)!, { manual: true });
  await pass(first); // still running: nothing to settle
  first.stop();

  const second = app();
  await pass(second);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  await pass(second);
  await vi.advanceTimersByTimeAsync(0);
  expect(ran).toEqual([id]);
  expect(second.get(id)).toMatchObject({ enabled: !once, lastErrorMessage: expect.stringContaining("stopped while this was running") });
});

it.each<[string, () => Promise<never>]>([
  ["found no sign-in", async () => { throw new ProviderNotConnectedError("anthropic"); }],
  ["failed", async () => { throw new Error("made up"); }],
])("a Run now that %s leaves the held job its run, after a restart too", async (_how, run) => {
  const first = app();
  const id = await heldDaily(first);
  first.onExecute(run);
  await first.executeJob(first.get(id)!, { manual: true });
  first.stop();

  connected.add("anthropic");
  const second = app();
  await pass(second);
  await vi.advanceTimersByTimeAsync(0);
  expect(ran).toEqual([id]);
});

describe("held-jobs.json in use by another program", () => {
  const file = () => join(dir, "held-jobs.json");
  const inFile = () => Object.keys((JSON.parse(readFileSync(file(), "utf-8")) as { holds: object }).holds);
  /** Each read of the file fails while `isLocked` says so. */
  function lock(isLocked: () => boolean) {
    const real = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: unknown[]) => {
      if (path === file() && isLocked()) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return (real as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    return () => { spy.mockRestore(); syncBuiltinESMExports(); };
  }

  it("for a moment: the write waits for it and keeps the other holds", async () => {
    const svc = app();
    const id = await heldDaily(svc);
    const { id: other } = svc.create("Other", "20 9 * * *", "Do it.");
    let refusals = 3;
    const unlock = lock(() => refusals > 0 && refusals-- > 0);
    try { await vi.advanceTimersByTimeAsync(10 * MINUTE); } finally { unlock(); }
    expect(refusals).toBe(0);
    expect(inFile().sort()).toEqual([id, other].sort());
  });

  it("just after a held run went well: it stays a run that went well", async () => {
    const svc = app();
    const id = await heldDaily(svc);
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([id]);
    const unlock = lock(() => true);
    try { await pass(svc); } finally { unlock(); }
    expect(svc.get(id)).toMatchObject({ lastStatus: "success" });
    expect(notices().filter((n) => n.key?.endsWith(id) && n.needsYou)).toEqual([]);
  });

  it("just after a job was held: pausing and resuming it still ends its hold", async () => {
    const svc = app();
    const { id } = svc.create("News", "5 9 * * *", "Do it.");
    await vi.advanceTimersByTimeAsync(10 * MINUTE); // held, and not looked at since
    expect(inFile()).toEqual([id]);
    const unlock = lock(() => true);
    try { svc.toggle(id); svc.toggle(id); } finally { unlock(); }
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(svc.get(id)!.enabled).toBe(true);
    expect(ran).toEqual([]);
  });

  it("for longer: the file is left alone, nothing starts that is not on record, and the next look saves it", async () => {
    const svc = app();
    const id = await heldDaily(svc);
    const { id: other } = svc.create("Other", "20 9 * * *", "Do it.");
    const before = readFileSync(file(), "utf-8");
    const unlock = lock(() => true);
    try {
      await vi.advanceTimersByTimeAsync(10 * MINUTE); // the other one is due, and held
      connected.add("anthropic");
      await pass(svc);
      await vi.advanceTimersByTimeAsync(0);
      expect(ran).toEqual([]);
    } finally { unlock(); }
    expect(readFileSync(file(), "utf-8")).toBe(before);
    expect(notices().filter((n) => n.title.startsWith("Scheduled jobs that were waiting"))).toEqual([]);
    connected.clear();
    await pass(svc);
    expect(inFile().sort()).toEqual([id, other].sort());
    connected.add("anthropic");
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    await pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect([...ran].sort()).toEqual([id, other].sort());
  });
});

it("a held run of an interval that is cut off is on record once, and its interval counts from it", async () => {
  const first = app();
  const { id } = first.create("News", "3h", "Do it.");
  await vi.advanceTimersByTimeAsync(3 * HOUR + 30 * MINUTE);
  expect(isHeldNow(first, id)).toBe(true);
  connected.add("anthropic");
  first.onExecute(() => { ran.push(id); return new Promise(() => {}); });
  const began = new Date().toISOString();
  await pass(first);
  first.stop();

  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  const second = app();
  await pass(second);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(second.listHistory(id).map(({ status }) => status)).toEqual(["error", "skipped"]);
  expect(second.get(id)!.intervalSince).toBe(began);
  expect(second.get(id)!.runningSince).toBeUndefined();
  expect(notices().filter((n) => n.key?.endsWith(id))).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2 * HOUR);
  expect(ran).toEqual([id]);
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(ran).toEqual([id, id]); // three hours after the one cut off
});

it("the run an interval was owed, made by hand, is not caught up again after a restart", async () => {
  const first = app();
  const { id } = first.create("News", "3h", "Do it.");
  await vi.advanceTimersByTimeAsync(7 * HOUR);
  connected.add("anthropic");
  await first.executeJob(first.get(id)!, { manual: true });
  first.stop();
  const second = app();
  await pass(second);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(ran).toEqual([id]);
});

it("an interval held over a restart catches up with one run, not its schedule's too", async () => {
  const first = app();
  const { id } = first.create("News", "3h", "Do it.");
  await vi.advanceTimersByTimeAsync(7 * HOUR);
  first.stop();
  const second = app();
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect([attempts, isHeldNow(second, id)]).toEqual([1, true]);
  connected.add("anthropic");
  await pass(second);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  await pass(second);
  expect(ran).toEqual([id]);
});

it.each([false, true])("a job given another time while it found no sign-in is not held for the old one (one-time: %s)", async (once) => {
  const svc = app();
  const { id } = svc.create("Report", "5 9 4 1 *", "Do it.", false, { once });
  svc.onExecute(async () => { svc.update(id, { schedule: "5 15 4 1 *" }); throw new ProviderNotConnectedError("anthropic"); });
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(svc.get(id)).toMatchObject({ enabled: true, consecutiveFailures: 0, lastStatus: "skipped" });
  expect(svc.get(id)!.finished).toBeFalsy();
  expect([isHeldNow(svc, id), notices()]).toEqual([false, []]);
  connected.add("anthropic");
  svc.onExecute(async () => { ran.push(id); return "Done."; });
  await pass(svc);
  await vi.advanceTimersByTimeAsync(5 * HOUR);
  expect(ran).toEqual([]);
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(ran).toEqual([id]);
});

it("a network failure is a failed run that is tried again, as any other", async () => {
  renewalFailed("anthropic", new TypeError("fetch failed"));
  const svc = app();
  const { id } = svc.create("News", "24h", "Do it.");
  await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
  expect(svc.get(id)).toMatchObject({ consecutiveFailures: 1, lastStatus: "error" });
  connected.add("anthropic");
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(ran).toEqual([id]);
});

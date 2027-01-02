// A job whose provider is not connected did not fail: it is held, the user is told once, and
// it runs once when that provider is connected, over a restart too.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderNotConnectedError } from "../agent-request/unattended-provider.js";
import { renewalFailed, renewalStarts } from "../auth/renewal-outcome.js";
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
    expect(svc.get(id)!.enabled).toBe(false);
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
    expect(notices().some((n) => n.key === `cron-missed:${id}`)).toBe(once);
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

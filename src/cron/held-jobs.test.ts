// A job whose provider is not connected did not fail: it is held, the user is told once, and
// it runs once when that provider is connected, over a restart too.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderNotConnectedError } from "../agent-request/unattended-provider.js";
import { renewalFailed, renewalStarts } from "../auth/renewal-interrupted.js";
import { inboxStore } from "../inbox/index.js";
import { setSetting } from "../settings.js";
import { CronService } from "./cron-service.js";
import { startHeldJobs } from "./held-jobs.js";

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
const pass = (svc: CronService) => startHeldJobs(svc, (id) => connected.has(id));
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
    const { id } = svc.create("News", "10m", "Do it.", false, kind === "a mission" ? {} : { agent: { agentId: "a", jobId: "j" } });
    await vi.advanceTimersByTimeAsync(5 * 60 * MINUTE);
    expect(svc.get(id)).toMatchObject({ enabled: true, consecutiveFailures: 0, lastStatus: "skipped", heldFor: { provider: "anthropic" } });
    expect(svc.listHistory(id)).toHaveLength(1);
    expect(attempts).toBe(1);
    expect(notices().map((n) => n.title)).toEqual([expect.stringMatching(/isn't connected, so its work is waiting$/)]);

    connected.add("anthropic");
    pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    pass(svc);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(ran).toEqual([id]);
    expect(svc.get(id)!.heldFor).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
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
    pass(second);
    await vi.advanceTimersByTimeAsync(10 * MINUTE); // past the start's own catching up
    pass(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([id]);
    expect(second.get(id)).toMatchObject({ enabled: false, lastStatus: "success" });
  });

  it("runs when the user gave it a provider that is connected, and on no other", async () => {
    const svc = app();
    const { id } = svc.create("News", "24h", "Do it.");
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    connected.add("xai");
    pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
    svc.update(id, { provider: "xai" });
    pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([id]);
  });

  it("follows the provider selected in the app when the job names none", async () => {
    setSetting("provider", "anthropic");
    const svc = app();
    svc.create("News", "24h", "Do it.");
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    connected.add("xai");
    const start = vi.spyOn(svc, "executeJob");
    pass(svc);
    expect(start).not.toHaveBeenCalled();
    setSetting("provider", "xai");
    pass(svc);
    expect(start).toHaveBeenCalledOnce();
  });

  it("waits while paused, and is owed nothing once its schedule was changed", async () => {
    const svc = app();
    const { id } = svc.create("News", "24h", "Do it.");
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    connected.add("anthropic");
    svc.toggle(id);
    pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
    svc.update(id, { schedule: "48h" });
    svc.toggle(id);
    pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
  });

  it("starts no more at once than may run, and the next pass takes the rest", async () => {
    const svc = app();
    svc.updateSettings({ maxConcurrent: 1 });
    const ids = ["a", "b"].map((name) => svc.create(name, "24h", "Do it.").id);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE + 5 * MINUTE);
    connected.add("anthropic");
    pass(svc);
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toHaveLength(1);
    pass(svc);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect([...ran].sort()).toEqual([...ids].sort());
  });
});

it("Run now answers why it did not run, counts nothing and holds nothing", async () => {
  const svc = app();
  const job = svc.create("News", "24h", "Do it.");
  await svc.executeJob(job, { manual: true });
  expect(svc.get(job.id)).toMatchObject({ lastStatus: "error", consecutiveFailures: 0, lastErrorMessage: expect.stringContaining("isn't connected") });
  expect(svc.get(job.id)!.heldFor).toBeUndefined();
  expect(svc.listHistory(job.id)).toHaveLength(1);
});

it("a held one-time job the user ran by hand is done", async () => {
  const svc = app();
  const { id } = svc.create("Report", "5 9 4 1 *", "Do it.", false, { once: true });
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  connected.add("anthropic");
  await svc.executeJob(svc.get(id)!, { manual: true });
  pass(svc);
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

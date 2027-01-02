import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { CronService, type CronJob } from "../../../cron/cron-service.js";
import type { ExecuteResult } from "../../../cron/cron-service-types.js";
import { broadcastMissionChanges, MISSIONS_CHANGED_FRAME } from "../../../cron/mission-changes.js";
import { inboxStore } from "../../../inbox/index.js";
import { AgentRunStore, type AgentTemplate } from "../../../agent-store/index.js";
import { ChatBridge, type LoopbackChatSocket } from "../../../broker-transport/chat-bridge.js";
import type { Role } from "../../../rbac.js";
import type { ServerContext } from "../../../server-context.js";
import { handleScheduledRoutes } from "./scheduled.js";
import type { ScheduledJobView, ScheduledRunView } from "./scheduled-view.js";

type Args = Parameters<typeof handleScheduledRoutes>;
const KEY = "ghp_" + "a1B2".repeat(10);

let dataDir = "";
let cron: CronService;
const broadcastAll = vi.fn();
/** How the next run ends. */
let outcome: () => Promise<ExecuteResult>;

const STEVE = { id: "tpl-steve", name: "Steve", personal: { jobs: [{ id: "job-mail", name: "Morning mail", purpose: "PRIVATE PURPOSE" }] } } as unknown as AgentTemplate;
const MATE = { id: "tpl-mate", name: "Tester" } as unknown as AgentTemplate;
const agentTemplateStore = { get: (id: string) => [STEVE, MATE].find((t) => t.id === id) ?? null };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-05T12:00:00Z"));
  dataDir = mkdtempSync(join(tmpdir(), "scheduled-"));
  cron = new CronService(dataDir);
  outcome = async () => ({ output: "All good.", status: "success" });
  cron.onExecute(() => outcome());
  cron.onAgentJob(() => outcome());
  broadcastMissionChanges(cron, broadcastAll);
  broadcastAll.mockClear();
});
afterEach(() => {
  cron.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

async function call(method: string, path: string, body: unknown = {}, role: Role = "operator") {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} });
  const res = {
    status: 0, text: "",
    writeHead(status: number) { res.status = status; return res; },
    end(chunk?: string) { if (chunk) res.text = chunk; return res; },
  };
  const ctx = { cronService: cron, dataDir, agentTemplateStore } as unknown as ServerContext;
  const handled = await handleScheduledRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, role);
  return { handled, status: res.status, text: res.text, body: (res.text ? JSON.parse(res.text) : {}) as { schedulerOn?: boolean; jobs: ScheduledJobView[]; job: ScheduledJobView; runs: ScheduledRunView[]; report?: string; started?: boolean; error?: string } };
}
const listed = async (): Promise<ScheduledJobView[]> => (await call("GET", "/api/scheduled")).body.jobs;
const opened = async (job: CronJob) => (await call("GET", `/api/scheduled/${job.id}`)).body;
const run = (job: CronJob, manual = true): Promise<void> => cron.executeJob(job, { manual });

describe("what the phone is told about a job", () => {
  it("is its name, owner, schedule and runs, never its prompt, keys, tools, model or files", async () => {
    const job = cron.create("Backup", "0 9 * * *", "SECRET PROMPT", false, {
      tz: "America/Chicago", provider: "xai", model: "grok-x", allowedTools: ["bash"], secretPlan: [{ secret: "MY_KEY", origin: "https://plan.example" }] as never,
    });
    outcome = async () => ({ output: "Done.", status: "success", reportPath: join(dataDir, "cron", "reports", job.id, "r1.md"), sessionId: "cron-x-1", provider: "xai", model: "grok-x" });
    await run(job);
    const [view] = await listed();
    expect(view).toEqual({
      id: job.id, name: "Backup", owner: { kind: "you" }, schedule: "0 9 * * *", utcOffsetMin: -360, paused: false, running: false,
      nextRunAt: "2027-01-05T15:00:00.000Z", last: { at: "2027-01-05T12:00:00.000Z", status: "success" }, waiting: 0,
    });
    const text = (await call("GET", "/api/scheduled")).text + (await call("GET", `/api/scheduled/${job.id}`)).text;
    for (const kept of ["SECRET PROMPT", "MY_KEY", "plan.example", "bash", "grok-x", "xai", "cron-x-1", "reports", "r1.md"]) expect(text, kept).not.toContain(kept);
  });

  it("names the agent a job is, its own name for the job, and a page only for a personal agent", async () => {
    cron.create("Steve · Morning mail", "30m", "p", false, { agent: { agentId: STEVE.id, jobId: "job-mail" } });
    cron.create(`heartbeat:proj-1:${MATE.id}`, "1h", "p", true, { agent: { agentId: MATE.id, projectId: "proj-1" } });
    cron.create("heartbeat:proj-1:gone", "1h", "p", true);
    expect((await listed()).map((j) => [j.name, j.owner])).toEqual([
      ["Morning mail", { kind: "agent", name: "Steve", agentId: STEVE.id, jobId: "job-mail" }],
      ["Check-in", { kind: "agent", name: "Tester" }],
      ["Check-in", { kind: "agent", name: "An agent" }],
    ]);
  });

  it("gives the clock the schedule is read on as it is at the next run, across daylight saving", async () => {
    vi.setSystemTime(new Date("2027-03-13T20:00:00Z")); // Saturday, the day before US clocks change
    cron.create("Daily", "0 9 * * *", "p", false, { tz: "America/Chicago" });
    cron.create("Auckland", "0 9 * * *", "p", false, { tz: "Pacific/Auckland" });
    expect((await listed()).map((j) => [j.nextRunAt, j.utcOffsetMin])).toEqual([
      ["2027-03-14T14:00:00.000Z", -300],
      ["2027-03-13T20:00:00.000Z".replace("13T", "14T"), 780],
    ]);
  });

  it("an interval's next run is when its timer fires, however often it is asked", async () => {
    const job = cron.create("Often", "30m", "p");
    const ran = vi.spyOn(cron, "executeJob").mockResolvedValue();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(cron.getNextRunAt(job)).toBe("2027-01-05T12:30:00.000Z");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(ran).toHaveBeenCalledTimes(1);
    expect((await listed())[0].nextRunAt).toBe("2027-01-05T13:00:00.000Z");
  });

  it("never run, paused, the scheduler off, and two hundred jobs", async () => {
    const job = cron.create("New", "0 9 * * *", "p");
    expect((await listed())[0]).toMatchObject({ last: null, paused: false });
    cron.toggle(job.id);
    expect((await listed())[0]).toMatchObject({ paused: true, nextRunAt: null });
    for (let i = 1; i < 200; i += 1) cron.create(`Job ${i}`, "0 9 * * *", "p");
    expect(await listed()).toHaveLength(200);
    cron.updateSettings({ enabled: false });
    expect((await call("GET", "/api/scheduled")).body.schedulerOn).toBe(false);
  });

  it("running now, and a run that could not start keeps how the one before it went", async () => {
    const job = cron.create("Slow", "0 9 * * *", "p");
    outcome = async () => ({ output: "", status: "failed", errorMessage: `it used ${KEY}` });
    await run(job);
    let finish = (_: ExecuteResult): void => undefined;
    outcome = () => new Promise((resolve) => { finish = resolve; });
    const going = run(job);
    await run(job); // skipped: the first is still going
    const view = (await listed())[0];
    expect(view).toMatchObject({ running: true, last: { status: "failed" } });
    expect(view.last?.why).toContain("it used");
    expect(JSON.stringify(view)).not.toContain(KEY);
    expect((await opened(job)).runs.map((r) => r.status)).toEqual(["skipped", "failed"]);
    finish({ output: "ok", status: "success" });
    await going;
    expect((await listed())[0]).toMatchObject({ running: false, last: { status: "success" } });
  });

  it("says when failures paused it, and when a one-time job has had its run", async () => {
    const failing = cron.create("Fails", "0 9 * * *", "p");
    outcome = async () => ({ output: "", status: "failed", errorMessage: "no" });
    for (let i = 0; i < 5; i += 1) await run(failing);
    const once = cron.create("Once", "0 9 6 1 *", "p", false, { once: true });
    outcome = async () => ({ output: "ok", status: "success" });
    await run(once); // Run now ends nothing
    cron.toggle(once.id);
    let [a, b] = await listed();
    expect([a.paused, a.pausedAfterFailures, b.paused, b.finished]).toEqual([true, 5, true, undefined]);
    cron.toggle(once.id);
    await run(once, false);
    [a, b] = await listed();
    expect([b.once, b.paused, b.finished]).toEqual([true, true, true]);
    cron.update(once.id, { schedule: "0 9 7 1 *", enabled: true });
    cron.toggle(once.id);
    [a, b] = await listed(); // given another day, then paused: that day has not been
    expect([a.pausedAfterFailures, b.paused, b.finished]).toEqual([5, true, undefined]);
  });

  it("says why a run failed without where things are on this computer", async () => {
    const job = cron.create("Fails", "0 9 * * *", "p");
    const why: string[] = [];
    for (const errorMessage of [
      "disk-write failed: ENOENT: no such file, open 'C:\\Users\\Jane Doe\\.lax\\cron\\reports\\x.md'", "cannot read C:/Users/Jane Doe/a b/notes.txt now", "\\\\nas\\Jane\\x.md is gone",
      "open /home/jane/.lax/x.md: denied", "see file:///Users/jane/x.md", "GET https://api.example/Users/jane failed: 3/4 parts, and/or none",
    ]) {
      outcome = async () => ({ output: "", status: "failed", errorMessage });
      await run(job);
      why.push((await listed())[0].last?.why ?? "");
      expect((await opened(job)).runs[0].why).toBe(why.at(-1));
    }
    expect(why).toEqual([
      "disk-write failed: ENOENT: no such file, open '(a file on your desktop)'", "cannot read (a file on your desktop) now", "(a file on your desktop) is gone",
      "open (a file on your desktop): denied", "see (a file on your desktop)", "GET https://api.example/Users/jane failed: 3/4 parts, and/or none",
    ]);
  });

  it("counts the calls of its own that wait for the user's yes", async () => {
    const mine = cron.create("Mine", "0 9 * * *", "p");
    const agents = cron.create("Steve · Morning mail", "0 9 * * *", "p", false, { agent: { agentId: STEVE.id, jobId: "job-mail" } });
    const item = (deferredCall: object, more: object = {}) => ({ needsYou: true, kind: "approval", deferredCall, ...more });
    vi.spyOn(inboxStore(), "list").mockReturnValue([
      item({ cronJobId: mine.id }), item({ cronJobId: mine.id }, { resolvedAt: 1 }), item({ cronJobId: "another" }),
      item({ agentJob: `${STEVE.id}:job-mail` }), item({ agentJob: `${STEVE.id}:job-mail` }), item({ agentJob: `${STEVE.id}:other` }),
    ] as never);
    expect((await listed()).map((j) => [j.id, j.waiting])).toEqual([[mine.id, 1], [agents.id, 2]]);
  });
});

describe("a run's report", () => {
  it("is the job's own file, masked, and never one outside its folder", async () => {
    const job = cron.create("Backup", "0 9 * * *", "p");
    const folder = join(dataDir, "cron", "reports", job.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "r1.md"), `# Report\n${KEY}`);
    writeFileSync(join(dataDir, "outside.md"), "OUTSIDE");
    for (const reportPath of [join(folder, "r1.md"), join(dataDir, "outside.md")]) {
      outcome = async () => ({ output: "Done.", status: "success", reportPath });
      await run(job);
    }
    const { runs } = await opened(job);
    expect(runs).toMatchObject([{ summary: "Done.", manual: true, hasReport: true }, { hasReport: true }]);
    const good = await call("GET", `/api/scheduled/${job.id}/runs/${runs[1].id}`);
    expect(good.body.report).toContain("# Report");
    expect(good.text).not.toContain(KEY);
    expect((await call("GET", `/api/scheduled/${job.id}/runs/${runs[0].id}`)).status).toBe(404);
    expect((await call("GET", `/api/scheduled/${job.id}/runs/none`)).status).toBe(404);
  });

  it("is the agent's own run for an agent's job, and no other agent's", async () => {
    const job = cron.create("Steve · Morning mail", "0 9 * * *", "p", false, { agent: { agentId: STEVE.id, jobId: "job-mail" } });
    outcome = async () => ({ output: "Short", status: "success", sessionId: "agent-run1" });
    await run(job);
    const kept = vi.spyOn(AgentRunStore.getInstance(), "get").mockReturnValue({ templateId: STEVE.id, result: "The whole report" } as never);
    const [{ id, hasReport }] = (await opened(job)).runs;
    expect(hasReport).toBe(true);
    expect((await call("GET", `/api/scheduled/${job.id}/runs/${id}`)).body.report).toBe("The whole report");
    expect(kept).toHaveBeenCalledWith("run1");
    kept.mockReturnValue({ templateId: "tpl-other", result: "Another's" } as never);
    expect((await call("GET", `/api/scheduled/${job.id}/runs/${id}`)).status).toBe(404);
  });
});

describe("run now, pause and resume", () => {
  it("starts a run that is recorded, and refuses a second while it runs", async () => {
    const job = cron.create("Backup", "0 9 * * *", "p");
    let finish = (_: ExecuteResult): void => undefined;
    outcome = () => new Promise((resolve) => { finish = resolve; });
    expect((await call("POST", `/api/scheduled/${job.id}/run`)).body).toEqual({ ok: true, started: true });
    expect((await call("POST", `/api/scheduled/${job.id}/run`)).status).toBe(409);
    finish({ output: "ok", status: "success" });
    await vi.advanceTimersByTimeAsync(0);
    expect((await opened(job)).runs).toMatchObject([{ status: "success", manual: true }]);
  });

  it("says a run waits when as many as may run at once are running, once however often it is asked, and that it was dropped", async () => {
    cron.settings.maxConcurrent = 1;
    outcome = () => new Promise(() => undefined);
    const [a, b] = ["A", "B"].map((name) => cron.create(name, "0 9 * * *", "p"));
    await call("POST", `/api/scheduled/${a.id}/run`);
    broadcastAll.mockClear();
    for (let i = 0; i < 2; i += 1) expect((await call("POST", `/api/scheduled/${b.id}/run`)).body).toEqual({ ok: true, started: false });
    expect(broadcastAll).toHaveBeenCalledWith(MISSIONS_CHANGED_FRAME);
    expect((await opened(b)).job).toMatchObject({ queued: true, running: false });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    const { job, runs } = await opened(b);
    expect(job).toMatchObject({ skipped: { at: "2027-01-05T12:03:00.000Z", why: expect.stringContaining("other jobs were still running") }, last: null });
    expect([job.queued, runs.length]).toEqual([undefined, 1]);
  });

  it("says so when nothing could be started", async () => {
    cron.executeHandler = null;
    const job = cron.create("Backup", "0 9 * * *", "p");
    expect((await call("POST", `/api/scheduled/${job.id}/run`)).status).toBe(503);
  });

  it("sets the state asked for, twice the same is once, and every tab and the phone hear of it", async () => {
    const job = cron.create("Backup", "0 9 * * *", "p");
    await Promise.resolve();
    broadcastAll.mockClear();
    for (const paused of [true, true]) expect((await call("POST", `/api/scheduled/${job.id}/paused`, { paused })).body.job.paused).toBe(true);
    await Promise.resolve();
    expect(broadcastAll.mock.calls).toEqual([[MISSIONS_CHANGED_FRAME]]);
    expect((await call("POST", `/api/scheduled/${job.id}/paused`, { paused: false })).body.job).toMatchObject({ paused: false, nextRunAt: expect.any(String) });
    for (const body of [{}, { paused: "yes" }, null]) expect((await call("POST", `/api/scheduled/${job.id}/paused`, body)).status).toBe(400);
    expect(cron.get(job.id)?.enabled).toBe(true);
  });

  it("leaves pausing an agent's job to the agent's own record", async () => {
    const job = cron.create("Steve · Morning mail", "0 9 * * *", "p", false, { agent: { agentId: STEVE.id, jobId: "job-mail" } });
    expect((await call("POST", `/api/scheduled/${job.id}/paused`, { paused: true })).status).toBe(409);
    expect(cron.get(job.id)?.enabled).toBe(true);
  });

  it("gives the agent nothing, a job that is gone a 404, and answers no other request", async () => {
    const job = cron.create("Backup", "0 9 * * *", "p");
    const ran = vi.spyOn(cron, "executeJob");
    for (const [method, path] of [["GET", ""], ["GET", `/${job.id}`], ["GET", `/${job.id}/runs/x`], ["POST", `/${job.id}/run`], ["POST", `/${job.id}/paused`]]) {
      expect((await call(method, `/api/scheduled${path}`, { paused: true }, "agent")).status, path).toBe(403);
      for (const role of ["user", "readonly"] as const) expect((await call(method, `/api/scheduled${path}`, { paused: true }, role)).status, `${role} ${path}`).toBe(403);
    }
    expect([ran.mock.calls.length, cron.get(job.id)?.enabled]).toEqual([0, true]);
    for (const [method, path] of [["GET", "/nope"], ["GET", "/nope/runs/x"], ["POST", "/nope/run"], ["POST", "/nope/paused"]]) {
      expect((await call(method, `/api/scheduled${path}`)).status, path).toBe(404);
    }
    for (const [method, path] of [["POST", ""], ["DELETE", `/${job.id}`], ["PATCH", `/${job.id}`], ["GET", `/${job.id}/run`], ["GET", `/${job.id}/runs`]]) {
      expect((await call(method, `/api/scheduled${path}`)).handled, `${method} ${path}`).toBe(false);
    }
  });

  it("the frame a change raises reaches the phone through the chat bridge", () => {
    let toServer: ((text: string) => void) | null = null;
    let open: (() => void) | null = null;
    const loopback: LoopbackChatSocket = { send: () => {}, onOpen: (h) => { open = h; }, onMessage: (h) => { toServer = h; }, onClose: () => {}, close: () => {} };
    const sent: string[] = [];
    new ChatBridge({ openLoopback: () => loopback }).attach({ send: (text) => { sent.push(text); }, onMessage: () => {}, onClose: () => {} });
    open!();
    toServer!(JSON.stringify(MISSIONS_CHANGED_FRAME));
    expect(sent.map((s) => JSON.parse(s) as unknown)).toContainEqual(MISSIONS_CHANGED_FRAME);
  });
});

// Failures pause an agent's job on its schedule. The agent's own record then
// says so too: its page used to show the job as running, and saving any change
// to the agent started it again.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-failed-agent-job-"));
const broadcastAll = vi.hoisted(() => vi.fn());
vi.mock("../../chat-ws/index.js", async (original) => ({ ...(await original<object>()), broadcastAll }));

const { AgentTemplateStore } = await import("../../agent-store/index.js");
const { createPersonalAgent, isPersonalAgent } = await import("../../agents/personal.js");
const { PERSONAL_AGENTS_CHANGED_FRAME, savePersonalAgentChange, setAgentJobPaused } = await import("../../agents/personal-agent-save.js");
const { agentJobMissions } = await import("../../cron/agent-jobs.js");
const { createCronTools } = await import("../../cron/tools.js");
const { handleCronRoutes } = await import("../../routes/bridges/cron.js");
const { CronService } = await import("../../cron/cron-service.js");
const { listInbox } = await import("../../inbox/index.js");
const { registerCronRunner } = await import("./cron-runner.js");

const cron = new CronService(mkdtempSync(join(tmpdir(), "lax-failed-agent-job-cron-")));
beforeAll(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2027-01-05T12:00:00Z")); });
afterAll(() => { cron.stop(); vi.useRealTimers(); });

it("the agent's record says failures paused its job, and only Resume starts it again", async () => {
  registerCronRunner({ cronService: cron } as never);
  const { id, jobs: [made] } = createPersonalAgent({ name: "Steve", job: "Mail", chatId: "chat-steve" });
  const save = (patch: object) => savePersonalAgentChange({ cron, broadcast: () => {}, fromPhone: false }, id, patch);
  await save({ jobs: [{ ...made, schedule: "30m" }, { name: "Trips", purpose: "Trips", schedule: "30m" }] });
  const jobsNow = () => { const agent = AgentTemplateStore.getInstance().get(id); return isPersonalAgent(agent) ? agent.personal.jobs : []; };
  const [mail, trips] = agentJobMissions(cron, id);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  const tripsNext = cron.getNextRunAt(trips);

  cron.onExecute(async () => "");
  cron.onAgentJob(async () => ({ output: "", status: "failed", errorMessage: "no" }));
  for (let i = 0; i < 5; i += 1) await cron.executeJob(mail, { manual: true });
  expect(jobsNow().map((job) => job.paused)).toEqual([true, undefined]);
  expect(broadcastAll).toHaveBeenCalledWith(PERSONAL_AGENTS_CHANGED_FRAME);
  expect(cron.getNextRunAt(trips)).toBe(tripsNext); // its other job keeps its time
  const [notice] = listInbox().items.filter((item) => item.title.includes("is paused"));
  expect(notice).toMatchObject({ title: `Steve's job "${mail.name}" is paused`, needsYou: true, from: { agentId: id, name: "Steve" } });
  expect(notice.body).toMatch(/neither its schedule nor its triggers start it\. Resume it in Steve's settings/);

  await save({ name: "Stephen" });
  expect(mail).toMatchObject({ enabled: false, pausedAfterFailures: 5 });
  await save({ jobs: jobsNow().map(({ paused: _was, ...job }) => job) });
  expect(mail).toMatchObject({ enabled: true, consecutiveFailures: 0 });
  expect(mail.pausedAfterFailures).toBeUndefined();
});

it("paused or resumed on the Missions page, the agent's record says the same, and saving the agent leaves it so", async () => {
  registerCronRunner({ cronService: cron } as never);
  const { id, jobs: [made] } = createPersonalAgent({ name: "Ann", job: "Mail", chatId: "chat-ann" });
  const save = (patch: object) => savePersonalAgentChange({ cron, broadcast: () => {}, fromPhone: false }, id, patch);
  await save({ jobs: [{ ...made, schedule: "30m" }] });
  const isPaused = () => { const agent = AgentTemplateStore.getInstance().get(id); return isPersonalAgent(agent) && agent.personal.jobs[0].paused === true; };
  const [mission] = agentJobMissions(cron, id);
  const request = async (method: string, path: string, body: object, role: "operator" | "agent" = "operator"): Promise<number> => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} });
    let status = 0;
    const res = { writeHead(code: number) { status = code; return res; }, end() { return res; } };
    await handleCronRoutes(method, new URL(`http://127.0.0.1/api/cron/${mission.id}${path}`), req as never, res as never, { cronService: cron } as never, role);
    return status;
  };
  const tool = () => createCronTools(cron).find((t) => t.name === "mission_schedule_toggle")!.execute({ id: mission.id });
  const ways: Array<[() => Promise<unknown>, boolean]> = [
    [() => request("POST", "/toggle", {}), true],
    [() => request("POST", "/toggle", {}), false],
    [() => request("PATCH", "", { enabled: false }), true],
    [() => request("PATCH", "", { enabled: true }), false],
    [tool, true],
  ];
  for (const [change, paused] of ways) {
    await change();
    expect([mission.enabled, isPaused()]).toEqual([!paused, paused]);
    await save({ name: paused ? "Anna" : "Ann" });
    expect([mission.enabled, isPaused()]).toEqual([!paused, paused]);
  }
  // What the user or the app stopped, the agent does not start again.
  expect((await tool()).status).toBe("blocked");
  expect(await request("POST", "/toggle", {}, "agent")).toBe(403);
  expect([mission.enabled, isPaused()]).toEqual([false, true]);
});

it("where an agent and a schedule differ on what is paused, the agent says what the schedule does from the start of the app on", async () => {
  const { id } = createPersonalAgent({ name: "Lee", job: "Mail", chatId: "chat-lee" });
  const at = mkdtempSync(join(tmpdir(), "lax-agree-cron-"));
  const before = new CronService(at); // nobody listens, as before the record was told
  const jobs = ["A", "B", "C", "D"].map((name) => ({ name, purpose: name, schedule: "30m" }));
  await savePersonalAgentChange({ cron: before, broadcast: () => {}, fromPhone: false }, id, { jobs });
  const record = () => { const agent = AgentTemplateStore.getInstance().get(id); return isPersonalAgent(agent) ? agent.personal.jobs : []; };
  const [a, , , d] = agentJobMissions(before, id);
  before.toggle(a.id); // failures, or the Missions page: off on the schedule alone
  setAgentJobPaused({ agentId: id, jobId: record()[1].id, paused: true }, () => {}); // resumed on the Missions page since
  before.toggle(d.id);
  setAgentJobPaused({ agentId: id, jobId: record()[3].id, paused: true }, () => {}); // both say paused; C, both on
  before.stop();
  const after = new CronService(at);
  registerCronRunner({ cronService: after } as never);
  expect(record().map((job) => job.paused === true)).toEqual([true, false, false, true]);
  expect(agentJobMissions(after, id).map((mission) => mission.enabled)).toEqual([false, true, true, false]);
  after.stop();
});

it("a one-time job that ran is over, not paused: the agent's record, its triggers and a later save leave it so", async () => {
  const at = mkdtempSync(join(tmpdir(), "lax-finished-cron-"));
  const first = new CronService(at);
  registerCronRunner({ cronService: first } as never);
  const { id, jobs: [made] } = createPersonalAgent({ name: "Kim", job: "Mail", chatId: "chat-kim" });
  const save = (on: InstanceType<typeof CronService>, patch: object) => savePersonalAgentChange({ cron: on, broadcast: () => {}, fromPhone: false }, id, patch);
  const record = () => { const agent = AgentTemplateStore.getInstance().get(id); return isPersonalAgent(agent) ? agent.personal.jobs : []; };
  await save(first, { jobs: [{ ...made, schedule: "0 9 6 1 *" }] });
  const [mission] = agentJobMissions(first, id);
  first.update(mission.id, { once: true });
  first.onExecute(async () => "");
  first.onAgentJob(async () => ({ output: "done", status: "success" }));
  await first.executeJob(mission);
  expect([mission.finished, mission.enabled, record()[0].paused]).toEqual([true, false, undefined]);
  first.stop();

  const after = new CronService(at);
  registerCronRunner({ cronService: after } as never);
  const [kept] = agentJobMissions(after, id);
  await save(after, { name: "Kimberly" });
  expect([kept.finished, kept.enabled, record()[0].paused]).toEqual([true, false, undefined]);
  await save(after, { jobs: [{ ...record()[0], schedule: "0 9 7 1 *" }] });
  expect([kept.finished, kept.enabled]).toEqual([false, true]);
  after.stop();
});

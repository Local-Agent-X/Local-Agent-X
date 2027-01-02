// Failures pause an agent's job on its schedule. The agent's own record then
// says so too: its page used to show the job as running, and saving any change
// to the agent started it again.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-failed-agent-job-"));
const broadcastAll = vi.hoisted(() => vi.fn());
vi.mock("../../chat-ws/index.js", async (original) => ({ ...(await original<object>()), broadcastAll }));

const { AgentTemplateStore } = await import("../../agent-store/index.js");
const { createPersonalAgent, isPersonalAgent } = await import("../../agents/personal.js");
const { PERSONAL_AGENTS_CHANGED_FRAME, savePersonalAgentChange } = await import("../../agents/personal-agent-save.js");
const { agentJobMissions } = await import("../../cron/agent-jobs.js");
const { CronService } = await import("../../cron/cron-service.js");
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

  await save({ name: "Stephen" });
  expect(mail).toMatchObject({ enabled: false, pausedAfterFailures: 5 });
  await save({ jobs: jobsNow().map(({ paused: _was, ...job }) => job) });
  expect(mail).toMatchObject({ enabled: true, consecutiveFailures: 0 });
  expect(mail.pausedAfterFailures).toBeUndefined();
});

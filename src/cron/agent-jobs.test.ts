// A scheduled job that belongs to an agent is a mission carrying an `agent`
// link. It runs as that agent, never through the mission runner; only the user
// sets or changes the link; and it is found by the link, so removing it works.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronService } from "./cron-service.js";
import type { CronJob, ExecuteResult } from "./cron-service-types.js";
import { agentJobMissions, heartbeatMission, heartbeatName, removeAgentJobSchedules, setHeartbeat, syncAgentJobSchedules } from "./agent-jobs.js";
import { agentMissionRefusal, carriesForeignGrant, locallyGrantedAuthority, MISSION_GRANT_FIELDS } from "./job-authority.js";

let dataDir = "";
let cron: CronService;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-agent-jobs-"));
  process.env.LAX_DATA_DIR = dataDir;
  cron = new CronService(dataDir);
  cron.updateSettings({ enabled: false });
});

afterEach(() => {
  cron.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const email = { jobId: "job-0000aaaa", name: "Steve · Email", purpose: "Manage my email.", schedule: "0 8 * * *" };
const travel = { jobId: "job-0000bbbb", name: "Steve · Travel", purpose: "Track my trips.", schedule: "1h" };

describe("syncAgentJobSchedules", () => {
  it("makes one mission per scheduled job, linked to the agent and the job", async () => {
    await syncAgentJobSchedules(cron, "tpl-steve", [email, travel, { jobId: "job-0000cccc", name: "Steve · Ideas", purpose: "Think." }]);
    const missions = agentJobMissions(cron, "tpl-steve");
    expect(missions.map((m) => m.name).sort()).toEqual(["Steve · Email", "Steve · Travel"]);
    expect(missions.find((m) => m.name === "Steve · Email")).toMatchObject({ schedule: "0 8 * * *", enabled: true, agent: { agentId: "tpl-steve", jobId: "job-0000aaaa" } });
  });

  it("follows a changed schedule, a pause, and a job that lost its schedule or is gone", async () => {
    await syncAgentJobSchedules(cron, "tpl-steve", [email, travel]);
    const emailMission = agentJobMissions(cron, "tpl-steve").find((m) => m.agent!.jobId === email.jobId)!;
    await syncAgentJobSchedules(cron, "tpl-steve", [{ ...email, schedule: "30m", paused: true }, { ...travel, schedule: undefined }]);
    const after = agentJobMissions(cron, "tpl-steve");
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: emailMission.id, schedule: "30m", enabled: false });
    await syncAgentJobSchedules(cron, "tpl-steve", []);
    expect(agentJobMissions(cron, "tpl-steve")).toEqual([]);
  });

  it("refuses a schedule the scheduler cannot read, and changes nothing", async () => {
    await syncAgentJobSchedules(cron, "tpl-steve", [email]);
    await expect(syncAgentJobSchedules(cron, "tpl-steve", [{ ...email, schedule: "every other tuesday" }, travel])).rejects.toThrow(/is not a schedule/);
    expect(agentJobMissions(cron, "tpl-steve").map((m) => m.schedule)).toEqual(["0 8 * * *"]);
  });

  it("never takes over a mission of the user's that has the same name", async () => {
    const mine = cron.create("Steve · Email", "0 9 * * *", "My own reminder about Steve's email.");
    await syncAgentJobSchedules(cron, "tpl-steve", [email]);
    expect(cron.get(mine.id)).toMatchObject({ schedule: "0 9 * * *", prompt: "My own reminder about Steve's email." });
    expect(cron.get(mine.id)!.agent).toBeUndefined();
    expect(agentJobMissions(cron, "tpl-steve")[0].name).toBe("Steve · Email (aaaa)");
  });

  it("removes an agent's missions when the agent is deleted, and leaves another agent's", async () => {
    await syncAgentJobSchedules(cron, "tpl-steve", [email]);
    await syncAgentJobSchedules(cron, "tpl-dotty", [{ ...travel, name: "Dotty · Posts" }]);
    await removeAgentJobSchedules(cron, "tpl-steve");
    expect(agentJobMissions(cron, "tpl-steve")).toEqual([]);
    expect(agentJobMissions(cron, "tpl-dotty")).toHaveLength(1);
  });
});

describe("a teammate's heartbeat", () => {
  const member = { projectId: "proj-1", agentId: "builtin-ceo", task: "Check in." };

  it("is created, rescheduled and removed, as one mission linked to the teammate", async () => {
    await setHeartbeat(cron, { ...member, schedule: "1h", enabled: true });
    const created = heartbeatMission(cron, "proj-1", "builtin-ceo")!;
    expect(created).toMatchObject({ name: heartbeatName("proj-1", "builtin-ceo"), schedule: "1h", agent: { agentId: "builtin-ceo", projectId: "proj-1" } });
    await setHeartbeat(cron, { ...member, schedule: "30m", enabled: true });
    expect(heartbeatMission(cron, "proj-1", "builtin-ceo")).toMatchObject({ id: created.id, schedule: "30m" });
    await setHeartbeat(cron, { ...member, schedule: "30m", enabled: false });
    expect(heartbeatMission(cron, "proj-1", "builtin-ceo")).toBeUndefined();
    expect(cron.list()).toEqual([]);
  });

  it("removes the mission when the teammate is fired: the delete is by id, found by the link", async () => {
    await setHeartbeat(cron, { ...member, schedule: "1h", enabled: true });
    // What firing used to do: pass the mission's name where its id is wanted.
    expect(await cron.delete(heartbeatName("proj-1", "builtin-ceo"))).toBe(false);
    expect(cron.list()).toHaveLength(1);
    await setHeartbeat(cron, member);
    expect(cron.list()).toEqual([]);
  });

  it("adopts a heartbeat made before heartbeats carried a link", async () => {
    const legacy = cron.create(heartbeatName("proj-1", "builtin-ceo"), "2h", "You are CEO... old pasted prompt", true);
    expect(legacy.agent).toBeUndefined();
    await setHeartbeat(cron, { ...member, schedule: "1h", enabled: true });
    expect(cron.list()).toHaveLength(1);
    expect(cron.get(legacy.id)).toMatchObject({ schedule: "1h", prompt: "Check in.", agent: { agentId: "builtin-ceo", projectId: "proj-1" } });
  });
});

describe("running one", () => {
  it("goes to the agent runner with the job, never to the mission runner", async () => {
    const missionRunner = vi.fn(async () => "mission ran");
    const agentRunner = vi.fn(async (_job: CronJob): Promise<ExecuteResult> => ({ output: "3 mails read", status: "success", sessionId: "agent-run-1" }));
    cron.onExecute(missionRunner);
    cron.onAgentJob(agentRunner);
    await syncAgentJobSchedules(cron, "tpl-steve", [email]);
    const [mission] = agentJobMissions(cron, "tpl-steve");
    await cron.executeJob(mission, { manual: true });
    expect(missionRunner).not.toHaveBeenCalled();
    expect(agentRunner).toHaveBeenCalledWith(expect.objectContaining({ id: mission.id, agent: { agentId: "tpl-steve", jobId: email.jobId } }), expect.objectContaining({ manual: true }));
    expect(cron.get(mission.id)).toMatchObject({ lastStatus: "success", lastResult: "3 mails read" });
  });

  it("fails rather than run an agent's job as a mission when no agent runner is registered", async () => {
    const missionRunner = vi.fn(async () => "mission ran");
    cron.onExecute(missionRunner);
    await syncAgentJobSchedules(cron, "tpl-steve", [email]);
    const [mission] = agentJobMissions(cron, "tpl-steve");
    await cron.executeJob(mission, { manual: true });
    expect(missionRunner).not.toHaveBeenCalled();
    expect(cron.get(mission.id)).toMatchObject({ lastStatus: "error" });
    expect(cron.get(mission.id)!.lastErrorMessage).toMatch(/belongs to an agent, and no agent runner is registered/);
  });

  it("an ordinary mission still goes to the mission runner", async () => {
    const missionRunner = vi.fn(async () => "mission ran");
    const agentRunner = vi.fn(async (): Promise<ExecuteResult> => ({ output: "x" }));
    cron.onExecute(missionRunner);
    cron.onAgentJob(agentRunner);
    const mission = cron.create("Morning brief", "0 7 * * *", "Summarize my day.");
    await cron.executeJob(mission, { manual: true });
    expect(missionRunner).toHaveBeenCalledTimes(1);
    expect(agentRunner).not.toHaveBeenCalled();
  });
});

describe("the agent link is the user's alone", () => {
  it("an agent may not set it, nor change a mission that carries it", async () => {
    expect(agentMissionRefusal({ agent: { agentId: "tpl-steve", jobId: "job-0000aaaa" } }, null)).toMatch(/Only the user can make a mission run as one of their agents/);
    await syncAgentJobSchedules(cron, "tpl-steve", [email]);
    const [mission] = agentJobMissions(cron, "tpl-steve");
    expect(agentMissionRefusal({ schedule: "1m" }, mission)).toMatch(/is an agent's own scheduled job/);
    expect(agentMissionRefusal({ prompt: "do something else" }, mission)).toMatch(/Only the user changes it/);
    expect(agentMissionRefusal({ schedule: "1m" }, cron.create("Mine", "1h", "p"))).toBeNull();
  });

  it("sync never carries it in: a link from the repo is dropped unless this computer made the same one", () => {
    expect(MISSION_GRANT_FIELDS).toContain("agent");
    const link = { agentId: "tpl-steve", jobId: "job-0000aaaa" };
    const incoming = { id: "cron_1", name: "x", schedule: "1h", prompt: "p", enabled: true, createdAt: "", agent: link } as CronJob;
    expect(carriesForeignGrant(incoming, locallyGrantedAuthority(incoming, undefined))).toBe(true);
    const local = { ...incoming, agent: { ...link } };
    const granted = locallyGrantedAuthority(incoming, local);
    expect(granted.agent).toEqual(link);
    expect(carriesForeignGrant(incoming, granted)).toBe(false);
    expect(carriesForeignGrant({ ...incoming, agent: { agentId: "tpl-other" } }, granted)).toBe(true);
  });
});

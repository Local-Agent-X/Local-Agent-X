/**
 * Scheduled jobs that belong to an agent: a personal agent's job with a
 * schedule, and a project teammate's heartbeat. Each is one mission carrying
 * an `agent` link (cron-service-types.ts). Its run goes through the agent
 * spawn door with that agent's own tools, model and rules
 * (cron-service-execute.ts runAsAgent), never through the mission runner.
 *
 * This is the one place that creates, changes and removes such missions, and
 * it finds them by their link, not by name: a mission is deleted by id, so a
 * lookup by name that is then passed as an id deletes nothing.
 */
import { isValidSchedule } from "./cron-parser.js";
import type { CronService } from "./cron-service.js";
import type { AgentJobLink, CronJob } from "./cron-service-types.js";

/** What a job of an agent's needs from the schedule: when, and whether it is paused. */
export interface ScheduledAgentJob {
  jobId: string;
  /** How the mission is named on the Missions page. */
  name: string;
  /** What the run is for, shown with the mission; the agent's run reads its own job. */
  purpose: string;
  schedule?: string;
  paused?: boolean;
}

const PROMPT_MAX = 5000;

const linked = (cron: CronService, match: (link: AgentJobLink) => boolean): CronJob[] =>
  cron.list().filter((job) => job.agent !== undefined && match(job.agent));

/** `name`, or `name` with a suffix, such that no other mission has it: a
 *  mission created under a name in use rewrites that mission instead. */
function freeName(cron: CronService, name: string, ownId: string | undefined, suffix: string): string {
  const taken = (candidate: string) => cron.list().some((job) => job.name === candidate && job.id !== ownId);
  return taken(name) ? `${name} (${suffix})` : name;
}

/** The missions that are this personal agent's scheduled jobs. */
export function agentJobMissions(cron: CronService, agentId: string): CronJob[] {
  return linked(cron, (link) => link.agentId === agentId && link.jobId !== undefined);
}

/**
 * Make the missions match a personal agent's jobs: one per job that has a
 * schedule, paused when the job is, and none for a job with no schedule or a
 * job that is gone. Throws on a schedule the scheduler cannot read, before
 * anything is changed.
 */
export async function syncAgentJobSchedules(cron: CronService, agentId: string, jobs: readonly ScheduledAgentJob[]): Promise<void> {
  const scheduled = jobs.filter((job) => job.schedule);
  for (const job of scheduled) {
    if (!isValidSchedule(job.schedule!)) {
      throw new Error(`"${job.schedule}" is not a schedule: use a cron expression ("0 8 * * *") or an interval ("30m", "1h")`);
    }
  }
  const existing = new Map(agentJobMissions(cron, agentId).map((mission) => [mission.agent!.jobId!, mission]));
  for (const job of scheduled) {
    const mission = existing.get(job.jobId);
    const name = freeName(cron, job.name, mission?.id, job.jobId.slice(-4));
    const prompt = job.purpose.slice(0, PROMPT_MAX);
    // A one-time job that ran stays off until it is given another time.
    const isOver = mission?.finished === true && mission.schedule === job.schedule;
    if (mission) cron.update(mission.id, { name, schedule: job.schedule!, prompt, enabled: !job.paused && !isOver });
    else cron.create(name, job.schedule!, prompt, false, { enabled: !job.paused, agent: { agentId, jobId: job.jobId } });
  }
  const keep = new Set(scheduled.map((job) => job.jobId));
  for (const [jobId, mission] of existing) if (!keep.has(jobId)) await cron.delete(mission.id);
}

/** Remove every scheduled job of an agent that is being deleted. */
export async function removeAgentJobSchedules(cron: CronService, agentId: string): Promise<void> {
  for (const mission of agentJobMissions(cron, agentId)) await cron.delete(mission.id);
}

/** The name a project teammate's heartbeat mission has always had. */
export const heartbeatName = (projectId: string, agentId: string): string => `heartbeat:${projectId}:${agentId}`;

/** A project teammate's heartbeat mission, or undefined: by its link, or, for
 *  one made before heartbeats carried a link, by its name. */
export function heartbeatMission(cron: CronService, projectId: string, agentId: string): CronJob | undefined {
  return linked(cron, (link) => link.agentId === agentId && link.projectId === projectId)[0]
    ?? cron.list().find((job) => !job.agent && job.name === heartbeatName(projectId, agentId));
}

/**
 * Set, change or remove a project teammate's heartbeat. No schedule, or
 * `enabled` false, removes it. One paused on its schedule (Missions, the phone,
 * or failures) stays paused: the roster does not know. The heartbeat runs as
 * that teammate.
 */
export async function setHeartbeat(
  cron: CronService,
  member: { projectId: string; agentId: string; task: string; schedule?: string; enabled?: boolean },
): Promise<void> {
  const mission = heartbeatMission(cron, member.projectId, member.agentId);
  if (!member.schedule || member.enabled === false) {
    if (mission) await cron.delete(mission.id);
    return;
  }
  if (!isValidSchedule(member.schedule)) throw new Error(`"${member.schedule}" is not a schedule`);
  const agent: AgentJobLink = { agentId: member.agentId, projectId: member.projectId };
  const prompt = member.task.slice(0, PROMPT_MAX);
  if (mission) cron.update(mission.id, { schedule: member.schedule, prompt, agent });
  else cron.create(heartbeatName(member.projectId, member.agentId), member.schedule, prompt, true, { agent });
}

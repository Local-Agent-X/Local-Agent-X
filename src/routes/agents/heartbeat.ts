// A project teammate's heartbeat: the scheduled check-in a roster entry asks
// for. One place makes the mission match the roster (cron/agent-jobs.ts
// setHeartbeat), called wherever the roster changes: hire, fire, and a roster
// edit. Firing used to pass the mission's name where its id was wanted, so the
// mission was never removed; an edited schedule never reached the mission.
import type { ServerContext } from "../../server-context.js";
import { setHeartbeat } from "../../cron/agent-jobs.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("routes.agents.heartbeat");

const MANAGER = "Follow this MANAGER procedure:\n1. Call agent_team_list to see your team\n2. Call issue_list to see ALL open issues\n3. Review completed tasks: leave feedback\n4. Review blocked tasks: help unblock\n5. Assign unassigned work\n6. Create brief status update\n7. If report hasn't made progress, use agent_wakeup\n";
const WORKER = "Follow this procedure:\n1. Review assigned issues — pick highest priority\n2. Call issue_checkout to lock it\n3. Read new comments\n4. Do the work\n5. Call issue_update to report\n6. If done, set status to \"done\"\n7. If blocked, set to \"blocked\" with comment\n8. Call issue_release when finished\n";

/** Make the heartbeat mission match the roster entry of `agentId` in
 *  `projectId`: created, rescheduled or removed. Never throws: a heartbeat
 *  that could not be set is logged, and the roster change stands. */
export async function applyHeartbeat(ctx: Pick<ServerContext, "cronService" | "agentTemplateStore" | "projectStore">, projectId: string, agentId: string): Promise<void> {
  try {
    const { ProjectRosterStore } = await import("../../project-rosters.js");
    const rosters = ProjectRosterStore.getInstance();
    const entry = rosters.get(projectId, agentId);
    const template = ctx.agentTemplateStore.get(agentId);
    const project = ctx.projectStore.get(projectId);
    if (!entry || !template || !project) {
      await setHeartbeat(ctx.cronService, { projectId, agentId, task: "" });
      return;
    }
    const manager = template.role === "ceo" || rosters.listByProject(projectId).some((r) => r.reportsTo === agentId);
    const task = `You are waking up for your scheduled check-in in project ${project.name}.\n\nFIRST: Call agent_whoami with agentId="${agentId}".\n\nTHEN ${manager ? MANAGER : WORKER}`;
    await setHeartbeat(ctx.cronService, { projectId, agentId, task, schedule: entry.heartbeatSchedule, enabled: entry.heartbeatEnabled });
    if (entry.heartbeatSchedule && entry.heartbeatEnabled) logger.info(`[heartbeat] ${template.name} in ${project.name}: ${entry.heartbeatSchedule}`);
  } catch (e) {
    logger.warn(`[heartbeat] not set for ${agentId} in ${projectId}: ${(e as Error).message}`);
  }
}

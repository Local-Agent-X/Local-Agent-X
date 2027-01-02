/**
 * A scheduled job that belongs to an agent, run to its end (cron/agent-jobs.ts
 * makes the missions; cron-service-execute.ts hands them here). A personal
 * agent's job runs as that agent's background run (personal-runs.ts). A
 * project teammate's heartbeat runs as that teammate, through the same spawn
 * door, with its own tools and model: it used to run as a mission, with the
 * main chat's tools and the teammate's prompt pasted into the task.
 */
import { EventBus } from "../event-bus.js";
import type { AgentJobLink, ExecuteContext, ExecuteResult } from "../cron/cron-service-types.js";
import { invokeAgent } from "./invoke.js";
import { runSessionOf, startPersonalAgentRun } from "./personal-runs.js";
import { redactCredentials } from "../security/secrets/index.js";

/** Resolves when the run with this id reports its result. */
function finished(runId: string): Promise<ExecuteResult> {
  return new Promise((resolve) => {
    const onResult = (event: { agentId: string; result?: string; success?: boolean }): void => {
      if (event.agentId !== runId) return;
      EventBus.off("handler:agent-result", onResult);
      const output = event.result || "";
      // `success === false` is the one failure signal on this event.
      resolve(event.success === false
        ? { output, status: "failed", errorMessage: redactCredentials(output).split("\n")[0]?.slice(0, 240) || "the run failed", sessionId: runSessionOf(runId) }
        : { output, status: "success", sessionId: runSessionOf(runId) });
    };
    EventBus.on("handler:agent-result", onResult);
  });
}

/** Run the job an agent link names. `task` is the mission's own text: a
 *  heartbeat's check-in procedure; a personal agent's job reads its own. */
export function runScheduledAgentJob(link: AgentJobLink, task: string, ctx?: Pick<ExecuteContext, "runsIn">): Promise<ExecuteResult> {
  const ref = link.jobId
    ? startPersonalAgentRun({ agentId: link.agentId, jobId: link.jobId, appAuthored: true })
    : invokeAgent(link.agentId, task, { ...(link.projectId ? { scope: { projectId: link.projectId } } : {}), harnessAuthoredTask: true });
  ctx?.runsIn(runSessionOf(ref.runId));
  return finished(ref.runId);
}

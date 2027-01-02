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
import { AgentCatalog } from "./catalog.js";
import { invokeAgent, resolveAgentModel } from "./invoke.js";
import { agentBindings } from "../session/agent-binding.js";
import type { AgentModelPin } from "./types.js";
import { runSessionOf, startPersonalAgentRun } from "./personal-runs.js";
import { ProviderNotConnectedError } from "../agent-request/unattended-provider.js";
import { redactCredentials } from "../security/secrets/index.js";

/** Resolves when the run with this id reports its result; rejects when it never started
 *  because its provider is not connected, as a mission's run does. */
function finished(runId: string): Promise<ExecuteResult> {
  return new Promise((resolve, reject) => {
    const onResult = (event: { agentId: string; result?: string; success?: boolean; notConnected?: string }): void => {
      if (event.agentId !== runId) return;
      EventBus.off("handler:agent-result", onResult);
      if (event.notConnected) return reject(new ProviderNotConnectedError(event.notConnected));
      const output = event.result || "";
      // `success === false` is the one failure signal on this event.
      resolve(event.success === false
        ? { output, status: "failed", errorMessage: redactCredentials(output).split("\n")[0]?.slice(0, 240) || "the run failed", sessionId: runSessionOf(runId) }
        : { output, status: "success", sessionId: runSessionOf(runId) });
    };
    EventBus.on("handler:agent-result", onResult);
  });
}

/** The model that run would be given, undefined for the user's default, and the chat it works for. */
export function scheduledAgentModel(link: AgentJobLink): { model: AgentModelPin | undefined; chat: string | undefined } {
  const scope = link.projectId ? { projectId: link.projectId } : undefined;
  const chat = link.jobId ? agentBindings().chatOf(link.agentId) ?? undefined : undefined;
  const definition = AgentCatalog.getInstance().get(link.agentId, scope);
  return { model: definition ? resolveAgentModel(definition, { scope, parentSessionId: chat }) : undefined, chat };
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

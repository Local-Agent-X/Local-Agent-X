import { cronJobView } from "./job-view.js";
import { displayCopy } from "../../../session/display-copy.js";
import type { RouteHandler } from "../../../server-context.js";
import { jsonResponse } from "../../../server-utils.js";
import { agentRunRefusal } from "../../../cron/job-authority.js";

type JobSubAgent = { id: string; name: string; role: string; status: string; currentTask?: string; tokensUsed: number; elapsed: number; recentTools: string[] };

/** The sub-agents a job's runs started, with what each is doing; none when they can't be read. */
async function activeSubAgents(id: string): Promise<JobSubAgent[]> {
  let subAgents: JobSubAgent[] = [];
  try {
    const { Handler } = await import("../../../agency/handler.js");
    const handler = Handler.getInstance();
    const agentsRaw = (handler as unknown as { agents: Map<string, { id: string; name: string; role: string; status: string; currentTask?: string; tokensUsed: number; startedAt: number; parentSessionId?: string; output: string[] }> }).agents;
    // Find sub-agents whose parentSessionId starts with cron-{id}
    const children = [...agentsRaw.values()].filter(a => a.parentSessionId?.startsWith(`cron-${id}-`));
    subAgents = children.map(a => {
      // Extract recent tool activity from output log (entries starting with [tool])
      const recentTools = a.output
        .filter(l => typeof l === "string" && l.startsWith("[tool] "))
        .slice(-5)
        .map(l => l.slice(7).replace(/\.\.\.$/, ""));
      return {
        id: a.id, name: a.name, role: a.role, status: a.status,
        currentTask: a.currentTask, tokensUsed: a.tokensUsed,
        elapsed: Date.now() - a.startedAt, recentTools,
      };
    });
  } catch {}
  return subAgents;
}

/** A job's runs: start one, stop it, list the past ones, and what is running now. */
export const handleCronRunRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "POST" && url.pathname.match(/^\/api\/cron\/[^/]+\/run$/)) {
    const id = url.pathname.split("/")[3];
    const job = ctx.cronService.get(id);
    if (!job) { json(404, { error: "Job not found" }); return true; }
    const refusal = role === "agent" ? agentRunRefusal(job) : null;
    if (refusal) { json(403, { error: refusal }); return true; }
    json(200, { ok: true, message: `Job "${job.name}" triggered` });
    ctx.cronService.executeJob(job, { manual: true }).catch(() => {});
    return true;
  }
  if (method === "POST" && url.pathname.match(/^\/api\/cron\/[^/]+\/cancel$/)) {
    const id = url.pathname.split("/")[3];
    if (!ctx.cronService.get(id)) { json(404, { error: "Job not found" }); return true; }
    // The tabs hear when the stopped run ends; asking it to stop changes nothing they show.
    json(200, { ok: true, cancelled: ctx.cronService.cancelRun(id) });
    return true;
  }
  // Per-job run history (newest first)
  if (method === "GET" && url.pathname.match(/^\/api\/cron\/[^/]+\/history$/)) {
    const id = url.pathname.split("/")[3];
    const job = ctx.cronService.get(id);
    if (!job) { json(404, { error: "Job not found" }); return true; }
    const limit = Math.min(parseInt(url.searchParams.get("limit") || "50") || 50, 200);
    json(200, { runs: displayCopy(ctx.cronService.listHistory(id, limit)) });
    return true;
  }
  // Live status of a cron job — includes any active sub-agents for this job
  if (method === "GET" && url.pathname.match(/^\/api\/cron\/[^/]+\/status$/)) {
    const id = url.pathname.split("/")[3];
    const job = ctx.cronService.get(id);
    if (!job) { json(404, { error: "Job not found" }); return true; }
    const running = ctx.cronService.isRunning(id);
    const nextRunAt = ctx.cronService.getNextRunAt(job);
    const subAgents = await activeSubAgents(id);
    json(200, { running, job: cronJobView(job), nextRunAt, subAgents: displayCopy(subAgents) }); return true;
  }

  return false;
};

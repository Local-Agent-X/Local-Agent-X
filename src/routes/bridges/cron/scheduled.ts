/**
 * What is scheduled, for the phone's Scheduled screen: the jobs, one job with
 * its recent runs, one run's report, run it now, pause or resume it. The only
 * job routes the phone may reach (broker-transport/device-paths.ts). What each
 * answer holds is scheduled-view.ts's; making, changing and deleting a job stay
 * on /api/cron, which the phone may not reach.
 *
 * The operator's only (the app and its paired phone), and so not for the agent: its own tools list and change jobs, and a job's authority is
 * never its to change (cron/job-authority.ts).
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { RouteHandler, ServerContext } from "../../../server-context.js";
import { jsonResponse, safeParseBody } from "../../../server-utils.js";
import { AgentRunStore } from "../../../agent-store/index.js";
import type { CronJob } from "../../../cron/cron-service-types.js";
import type { CronRunRecord } from "../../../cron/run-history.js";
import { confineToDir } from "../../../security/layer/index.js";
import { displayCopy } from "../../../session/display-copy.js";
import { agentRunIdOf, scheduledJobViews, scheduledRunView } from "./scheduled-view.js";

const RUNS_SHOWN = 20;
/** Every run a job's history keeps (cron/run-history.ts). */
const RUNS_KEPT = 200;

/** A run's whole report, or null when it has none any more. Only ever the job's
 *  own: a file in its report folder, or a run of the agent it belongs to. */
function reportOf(job: CronJob, run: CronRunRecord, dataDir: string): string | null {
  const agentRunId = agentRunIdOf(run);
  if (agentRunId !== undefined) {
    const agentRun = AgentRunStore.getInstance().get(agentRunId);
    return agentRun && agentRun.templateId === job.agent?.agentId ? agentRun.result || null : null;
  }
  if (!run.reportPath) return null;
  const file = confineToDir(join(dataDir, "cron", "reports"), join(job.id, basename(run.reportPath)));
  return file && existsSync(file) ? readFileSync(file, "utf-8") : null;
}

/** Pause or resume a job that is not an agent's own; what stopped it, or null. */
function setPaused(job: CronJob, paused: unknown, ctx: ServerContext): { status: number; error: string } | null {
  if (typeof paused !== "boolean") return { status: 400, error: "paused must be true or false" };
  // An agent's job is paused on the agent's record, which the schedule is made from
  // again at every change to the agent: pausing it here would not last.
  if (job.agent?.jobId !== undefined) return { status: 409, error: "This job belongs to an agent. Pause it on the agent's page." };
  if (job.enabled === paused) ctx.cronService.toggle(job.id);
  return null;
}

export const handleScheduledRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const path = /^\/api\/scheduled(?:\/([^/]+)(?:\/(run|paused|runs)(?:\/([^/]+))?)?)?$/.exec(url.pathname);
  if (!path) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const [, id, part, runId] = path;
  const action = `${method} ${part ?? ""}${runId === undefined ? "" : "/"}`;
  if (!["GET ", "GET runs/", "POST run", "POST paused"].includes(action) || (method === "POST" && id === undefined)) return false;
  if (role !== "operator") { json(403, { error: "Only the operator sees and changes what is scheduled here. An agent has the mission_schedule tools." }); return true; }

  const { cronService } = ctx;
  if (id === undefined) {
    json(200, displayCopy({ schedulerOn: cronService.getSettings().enabled, jobs: scheduledJobViews(cronService.list(), ctx) }));
    return true;
  }
  const job = cronService.get(id);
  if (!job) { json(404, { error: "That job is no longer scheduled", code: "gone" }); return true; }

  if (action === "GET ") {
    const runs = cronService.listHistory(id, RUNS_SHOWN).map(scheduledRunView);
    json(200, displayCopy({ schedulerOn: cronService.getSettings().enabled, job: scheduledJobViews([job], ctx)[0], runs }));
  } else if (action === "GET runs/") {
    const run = cronService.listHistory(id, RUNS_KEPT).find((candidate) => candidate.id === runId);
    const report = run ? reportOf(job, run, ctx.dataDir) : null;
    if (report === null) json(404, { error: "That report is no longer kept", code: "gone" });
    else json(200, displayCopy({ report }));
  } else if (action === "POST run") {
    if (cronService.isRunning(id)) { json(409, { error: "It is already running", code: "running" }); return true; }
    cronService.executeJob(job, { manual: true }).catch(() => {});
    const started = cronService.isRunning(id);
    // Not started while as many jobs as may run at once are running: it waits for one to finish.
    if (!started && !cronService.isWaiting(id)) json(503, { error: "It did not start. Your desktop may still be starting up." });
    else json(200, { ok: true, started });
  } else {
    const body = await safeParseBody(req) as { paused?: unknown } | null;
    const refused = setPaused(job, body?.paused, ctx);
    if (refused) json(refused.status, { error: refused.error });
    else json(200, displayCopy({ job: scheduledJobViews([job], ctx)[0] }));
  }
  return true;
};

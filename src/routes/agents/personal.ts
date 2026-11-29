// Personal agents over HTTP: the sidebar's Agents section and each agent's
// settings menu. Thin: the rules live in agents/personal.ts. Every write is the
// user's alone (an agent never creates or changes one from here) and tells the
// open tabs.
import { randomBytes } from "node:crypto";
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import {
  PersonalAgentError, createPersonalAgent, deletePersonalAgent, listPersonalAgents, updatePersonalAgent,
} from "../../agents/personal.js";
import { connectedConnectors } from "../../integrations/connectors.js";
import { startPersonalAgentRun } from "../../agents/personal-runs.js";
import { listAgentActivity, replayAgentActivity } from "../../agents/activity.js";
import { approvalRecordOf } from "../../agents/approval-record.js";
import { Handler } from "../../agency/handler.js";
import { clearAgentBrowser, closeAgentBrowser } from "../../agents/personal-browser-admin.js";
import { removeAgentJobSchedules, syncAgentJobSchedules } from "../../cron/agent-jobs.js";
import { isValidSchedule } from "../../cron/cron-parser.js";

const BASE = "/api/personal-agents";

/** What is wrong with a schedule among these jobs, or undefined. */
function badSchedule(jobs: unknown): string | undefined {
  if (!Array.isArray(jobs)) return undefined;
  for (const job of jobs) {
    const schedule = (job as { schedule?: unknown } | null)?.schedule;
    if (typeof schedule === "string" && schedule.trim() && !isValidSchedule(schedule.trim())) {
      return `"${schedule}" is not a schedule: use a cron expression ("0 8 * * *") or an interval ("30m", "1h")`;
    }
  }
  return undefined;
}

/** What the tabs redraw on: the sidebar's Agents section and an open settings menu. */
export const PERSONAL_AGENTS_CHANGED_FRAME = { type: "settings_changed", settings: { personalAgents: true } } as const;

export const handlePersonalAgentRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === BASE) {
    // `working`: a run of it is under way, which the sidebar shows. The run
    // handler knows the live runs; the run record is written when one ends.
    const live = Handler.getInstance().getAgentStatus();
    const busy = new Set((Array.isArray(live) ? live : [live]).filter((run) => run.status === "working" && run.templateId).map((run) => run.templateId));
    const agents = listPersonalAgents(ctx.agentTemplateStore).map((agent) => ({ ...agent, working: busy.has(agent.id) }));
    json(200, { agents });
    return true;
  }
  // What is connected to LAX: the switches an agent's settings show.
  if (method === "GET" && url.pathname === `${BASE}/connectors`) {
    json(200, { connectors: connectedConnectors().map(({ id, kind, name, icon, description }) => ({ id, kind, name, icon, description })) });
    return true;
  }

  const id = url.pathname.startsWith(`${BASE}/`) ? decodeURIComponent(url.pathname.slice(BASE.length + 1)) : null;
  // GET /api/personal-agents/<id>/activity[/<entry>]: what the agent did, and one entry step by step.
  const activity = method === "GET" && id !== null ? /^([^/]+)\/activity(?:\/(.+))?$/.exec(id) : null;
  if (activity) {
    if (role === "agent") { json(403, { error: "An agent's activity is the user's to read" }); return true; }
    if (!activity[2]) { json(200, { activity: listAgentActivity(activity[1]) }); return true; }
    const replay = replayAgentActivity(activity[1], activity[2]);
    json(replay ? 200 : 404, replay ?? { error: "No such entry in this agent's activity" });
    return true;
  }
  // GET /api/personal-agents/<id>/approvals: what the user answered to its drafts.
  const record = method === "GET" && id !== null ? /^([^/]+)\/approvals$/.exec(id) : null;
  if (record) {
    if (role === "agent") { json(403, { error: "An agent's approval record is the user's to read" }); return true; }
    json(200, { approvals: approvalRecordOf(record[1]) });
    return true;
  }
  const creating = method === "POST" && id === null;
  const changing = (method === "PATCH" || method === "DELETE") && id !== null && !id.includes("/");
  // POST /api/personal-agents/<id>/jobs/<jobId>/run: run one job now.
  const running = method === "POST" && id !== null ? /^([^/]+)\/jobs\/([^/]+)\/run$/.exec(id) : null;
  if (!creating && !changing && !running) return false;
  if (role === "agent") { json(403, { error: "Only the user can create, change or run a personal agent" }); return true; }

  try {
    if (running) {
      const ref = startPersonalAgentRun({ agentId: running[1], jobId: running[2], appAuthored: true }, ctx.agentTemplateStore);
      json(200, { ok: true, runId: ref.runId });
      return true;
    }
    if (method === "DELETE") {
      deletePersonalAgent(id!, ctx.agentTemplateStore);
      await removeAgentJobSchedules(ctx.cronService, id!);
      // Its own sign-ins go with it.
      await clearAgentBrowser(id!);
      ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
      json(200, { ok: true });
      return true;
    }
    const body = await safeParseBody(req) as Record<string, unknown> | null;
    if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    if (method === "PATCH") {
      // The schedules are checked before the agent is changed: a schedule the
      // scheduler cannot read changes nothing.
      const refused = badSchedule(body.jobs);
      if (refused) { json(400, { error: refused }); return true; }
      const agent = updatePersonalAgent(id!, body, ctx.agentTemplateStore);
      // Whose sign-ins it carries changed: what its chat has open closes, so
      // the next page opens on the right ones.
      if (body.browser !== undefined || body.blockedSites !== undefined) await closeAgentBrowser(agent.id);
      await syncAgentJobSchedules(ctx.cronService, agent.id, agent.jobs.map((job) => ({
        jobId: job.id, name: `${agent.name} · ${job.name}`, purpose: job.purpose,
        ...(job.schedule ? { schedule: job.schedule } : {}), ...(job.paused ? { paused: true } : {}),
      })));
      ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
      json(200, { agent });
      return true;
    }
    // The standing chat is an ordinary chat id, so everything that treats a
    // chat as the user's (memory, search, the phone) treats this one so too.
    const chatId = `chat-${randomBytes(8).toString("hex")}`;
    const agent = createPersonalAgent({ name: body.name, job: body.job, icon: body.icon, chatId }, ctx.agentTemplateStore);
    const now = Date.now();
    await ctx.saveSession({ id: chatId, title: agent.name, messages: [], createdAt: now, updatedAt: now });
    ctx.broadcastAll({ type: "chat_list_changed", at: now });
    ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
    json(200, { agent });
    return true;
  } catch (e) {
    if (e instanceof PersonalAgentError) { json(e.status, { error: e.message }); return true; }
    throw e;
  }
};

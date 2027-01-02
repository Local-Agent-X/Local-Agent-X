// Personal agents over HTTP: the sidebar's Agents section and each agent's
// settings menu. Thin: the rules live in agents/personal.ts. Every write is the
// user's alone (an agent never creates or changes one from here) and tells the
// open tabs.
import { randomBytes } from "node:crypto";
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import {
  PersonalAgentError, createPersonalAgent, deletePersonalAgent, listPersonalAgents,
} from "../../agents/personal.js";
import { personalAgentFromRole } from "../../agents/personal-convert.js";
import { cameThroughPhoneTunnel } from "../../broker-transport/phone-tunnel-marker.js";
import { DesktopOnlyChangeError, PERSONAL_AGENTS_CHANGED_FRAME, StalePersonalAgentError, savePersonalAgentChange } from "../../agents/personal-agent-save.js";
import { agentBindings } from "../../session/agent-binding.js";
import { ProjectRosterStore } from "../../project-rosters.js";
import { connectedConnectors } from "../../integrations/connectors.js";
import { startPersonalAgentRun } from "../../agents/personal-runs.js";
import { listAgentActivity, replayAgentActivity } from "../../agents/activity.js";
import { approvalRecordOf } from "../../agents/approval-record.js";
import { Handler } from "../../agency/handler.js";
import { clearAgentBrowser } from "../../agents/personal-browser-admin.js";
import { removeAvatar } from "../../agents/personal-avatar.js";
import { removeAgentJobSchedules } from "../../cron/agent-jobs.js";
import { capabilityCatalog } from "../../agents/personal-capabilities.js";
import { suggestCapabilities } from "../../agents/personal-capability-suggest.js";
import { roomStore } from "../../rooms/room-store.js";
import { agentInbox } from "../../agents/agent-inbox.js";
import { reorderPersonalAgents } from "../../agents/personal-order.js";
import { homeStandingChats } from "../../agents/personal-chat-home.js";
import type { ServerContext } from "../../server-context.js";
import { displayCopy } from "../../session/display-copy.js";

const BASE = "/api/personal-agents";

/** One of the user's own chats (not an app's, a run's, a scheduled job's or
 *  the editor's) that belongs to no agent yet. */
const OWN_CHAT = /^(chat|mobile)-[A-Za-z0-9_-]{1,120}$/;

/** The existing chat the user chose as the agent's standing chat, history and
 *  all; undefined when they chose none (a new one is made). */
function adoptedChat(value: unknown, ctx: { sessionStore: { load(id: string): unknown } }): { chatId: string } | { error: string } | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !OWN_CHAT.test(value)) return { error: "Only one of your own chats can become an agent's chat" };
  if (agentBindings().get(value)) return { error: "That chat already belongs to an agent" };
  if (!ctx.sessionStore.load(value)) return { error: "No such chat" };
  return { chatId: value };
}

/** Every agent with its chat on this computer, an agent synced from another
 *  one included (agents/personal-chat-home.ts); a chat started for one that
 *  had none is saved here, empty and titled with its name. */
async function homeChats(ctx: Pick<ServerContext, "agentTemplateStore" | "sessionStore" | "saveSession" | "broadcastAll">): Promise<void> {
  const started = homeStandingChats((chatId) => ctx.sessionStore.load(chatId)?.messages.length, ctx.agentTemplateStore);
  const now = Date.now();
  for (const chat of started) await ctx.saveSession({ id: chat.chatId, title: chat.name, messages: [], createdAt: now, updatedAt: now });
  if (started.length) ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
}

/** The agents with `working`: a run of it is under way, which the sidebar and
 *  the phone show. The run handler knows the live runs; the run record is
 *  written when one ends. */
function personalAgentsWithWork(ctx: { agentTemplateStore: Parameters<typeof listPersonalAgents>[0] }) {
  const live = Handler.getInstance().getAgentStatus();
  const busy = new Set((Array.isArray(live) ? live : [live]).filter((run) => run.status === "working" && run.templateId).map((run) => run.templateId));
  return listPersonalAgents(ctx.agentTemplateStore).map((agent) => ({ ...agent, working: busy.has(agent.id) }));
}

/** POST /api/personal-agents/order {ids}: the order the user dragged their agents into
 *  (agents/personal-order.ts); every list of them, the phone's too, shows it. */
export const handleAgentOrderRoute: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (method !== "POST" || url.pathname !== `${BASE}/order`) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role === "agent") { json(403, { error: "Only the user orders their agents" }); return true; }
  const body = await safeParseBody(req) as { ids?: unknown } | null;
  const ids = Array.isArray(body?.ids) ? body.ids.filter((id): id is string => typeof id === "string") : [];
  if (!reorderPersonalAgents(ids, ctx.agentTemplateStore)) { json(400, { error: "Name the agents in their new order" }); return true; }
  ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
  json(200, { agents: personalAgentsWithWork(ctx) });
  return true;
};

export const handlePersonalAgentRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === BASE) {
    if (role !== "agent") await homeChats(ctx);
    json(200, { agents: personalAgentsWithWork(ctx) });
    return true;
  }
  // What is connected to LAX: the switches an agent's settings show.
  if (method === "GET" && url.pathname === `${BASE}/connectors`) {
    json(200, { connectors: connectedConnectors().map((connector) => ({ id: connector.id, kind: connector.kind, name: connector.name, icon: connector.icon, description: connector.description, tools: connector.toolNames() })) });
    return true;
  }

  // What an agent can be given, by capability: the Tools section and the New agent card.
  if (method === "GET" && url.pathname === `${BASE}/capabilities`) {
    json(200, { capabilities: capabilityCatalog() });
    return true;
  }
  // The capabilities a model suggests for a job the user described. Only a
  // suggestion: nothing is made or changed until the user saves.
  if (method === "POST" && url.pathname === `${BASE}/suggest-capabilities`) {
    if (role === "agent") { json(403, { error: "Only the user can set up a personal agent" }); return true; }
    const body = await safeParseBody(req) as { description?: unknown } | null;
    const description = typeof body?.description === "string" ? body.description : "";
    if (!description.trim()) { json(400, { error: "Say what the agent's job is" }); return true; }
    json(200, { suggestions: await suggestCapabilities(description) });
    return true;
  }

  const id = url.pathname.startsWith(`${BASE}/`) ? decodeURIComponent(url.pathname.slice(BASE.length + 1)) : null;
  // GET /api/personal-agents/<id>: one agent, as the list shows it (the phone's agent page).
  if (method === "GET" && id !== null && !id.includes("/")) {
    const agent = personalAgentsWithWork(ctx).find((candidate) => candidate.id === id);
    json(agent ? 200 : 404, agent ? { agent } : { error: "No such agent" });
    return true;
  }
  // GET /api/personal-agents/<id>/activity[/<entry>]: what the agent did, and one entry step by step.
  const activity = method === "GET" && id !== null ? /^([^/]+)\/activity(?:\/(.+))?$/.exec(id) : null;
  if (activity) {
    if (role === "agent") { json(403, { error: "An agent's activity is the user's to read" }); return true; }
    if (!activity[2]) { json(200, { activity: displayCopy(listAgentActivity(activity[1])) }); return true; }
    const replay = replayAgentActivity(activity[1], activity[2]);
    json(replay ? 200 : 404, displayCopy(replay) ?? { error: "No such entry in this agent's activity" });
    return true;
  }
  // GET /api/personal-agents/<id>/approvals: what the user answered to its drafts.
  const record = method === "GET" && id !== null ? /^([^/]+)\/approvals$/.exec(id) : null;
  if (record) {
    if (role === "agent") { json(403, { error: "An agent's approval record is the user's to read" }); return true; }
    json(200, { approvals: displayCopy(approvalRecordOf(record[1])) });
    return true;
  }
  const creating = method === "POST" && id === null;
  const changing = (method === "PATCH" || method === "DELETE") && id !== null && !id.includes("/");
  // POST /api/personal-agents/<id>/jobs/<jobId>/run: run one job now.
  const running = method === "POST" && id !== null ? /^([^/]+)\/jobs\/([^/]+)\/run$/.exec(id) : null;
  if (!creating && !changing && !running) return false;
  if (role !== "operator") { json(403, { error: "Only the user can create, change or run a personal agent" }); return true; }

  try {
    if (running) {
      const ref = startPersonalAgentRun({ agentId: running[1], jobId: running[2], appAuthored: true }, ctx.agentTemplateStore);
      json(200, { ok: true, runId: ref.runId });
      return true;
    }
    if (method === "DELETE") {
      deletePersonalAgent(id!, ctx.agentTemplateStore);
      await removeAgentJobSchedules(ctx.cronService, id!);
      // Its own sign-ins, its picture and its notes go with it, and it leaves every room it was in.
      await clearAgentBrowser(id!);
      removeAvatar(id!);
      roomStore().leaveAll(id!);
      agentInbox().removeAgent(id!);
      ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
      json(200, { ok: true });
      return true;
    }
    const body = await safeParseBody(req) as Record<string, unknown> | null;
    if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    if (method === "PATCH") {
      const agent = await savePersonalAgentChange(
        { cron: ctx.cronService, broadcast: (frame) => ctx.broadcastAll(frame as typeof PERSONAL_AGENTS_CHANGED_FRAME), store: ctx.agentTemplateStore, fromPhone: cameThroughPhoneTunnel(req) },
        id!, body,
      );
      json(200, { agent });
      return true;
    }
    const adopted = adoptedChat(body.chatId, ctx);
    if (adopted && "error" in adopted) { json(400, { error: adopted.error }); return true; }
    // The standing chat is an ordinary chat id, so everything that treats a
    // chat as the user's (memory, search, the phone) treats this one so too.
    const chatId = adopted?.chatId ?? `chat-${randomBytes(8).toString("hex")}`;
    const agent = typeof body.fromAgent === "string"
      ? personalAgentFromRole({
        templateId: body.fromAgent, job: body.job, name: body.name, chatId,
        onATeam: ProjectRosterStore.getInstance().listByAgent(body.fromAgent).length > 0,
      }, ctx.agentTemplateStore)
      : createPersonalAgent({ name: body.name, job: body.job, icon: body.icon, instructions: body.instructions, capabilities: body.capabilities, chatId }, ctx.agentTemplateStore);
    const now = Date.now();
    if (!adopted) await ctx.saveSession({ id: chatId, title: agent.name, messages: [], createdAt: now, updatedAt: now });
    ctx.broadcastAll({ type: "chat_list_changed", at: now });
    ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
    json(200, { agent });
    return true;
  } catch (e) {
    // `agent` tells a stale change's 409 from a taken name's.
    if (e instanceof StalePersonalAgentError) { json(e.status, { error: e.message, agent: e.agent }); return true; }
    if (e instanceof DesktopOnlyChangeError) { json(e.status, { error: e.message, code: e.code }); return true; }
    if (e instanceof PersonalAgentError) { json(e.status, { error: e.message }); return true; }
    throw e;
  }
};

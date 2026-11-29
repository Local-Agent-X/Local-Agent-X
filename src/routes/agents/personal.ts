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

const BASE = "/api/personal-agents";

/** What the tabs redraw on: the sidebar's Agents section and an open settings menu. */
export const PERSONAL_AGENTS_CHANGED_FRAME = { type: "settings_changed", settings: { personalAgents: true } } as const;

export const handlePersonalAgentRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === BASE) {
    json(200, { agents: listPersonalAgents(ctx.agentTemplateStore) });
    return true;
  }
  // What is connected to LAX: the switches an agent's settings show.
  if (method === "GET" && url.pathname === `${BASE}/connectors`) {
    json(200, { connectors: connectedConnectors().map(({ id, kind, name, icon, description }) => ({ id, kind, name, icon, description })) });
    return true;
  }

  const id = url.pathname.startsWith(`${BASE}/`) ? decodeURIComponent(url.pathname.slice(BASE.length + 1)) : null;
  const creating = method === "POST" && id === null;
  const changing = (method === "PATCH" || method === "DELETE") && id !== null && !id.includes("/");
  if (!creating && !changing) return false;
  if (role === "agent") { json(403, { error: "Only the user can create or change a personal agent" }); return true; }

  try {
    if (method === "DELETE") {
      deletePersonalAgent(id!, ctx.agentTemplateStore);
      ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
      json(200, { ok: true });
      return true;
    }
    const body = await safeParseBody(req) as Record<string, unknown> | null;
    if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    if (method === "PATCH") {
      const agent = updatePersonalAgent(id!, body, ctx.agentTemplateStore);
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

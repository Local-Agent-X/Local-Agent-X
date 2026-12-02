// POST /api/personal-agents/<id>/save-as-role {name}: save one of the user's
// agents as a role (agents/personal-convert.ts roleFromPersonalAgent), for
// chats and rooms to hand work to and new agents to start from. The user's
// only; the open tabs re-read their lists.
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { PersonalAgentError } from "../../agents/personal.js";
import { roleFromPersonalAgent } from "../../agents/personal-convert.js";
import { PERSONAL_AGENTS_CHANGED_FRAME } from "../../agents/personal-agent-save.js";

const PATH = /^\/api\/personal-agents\/([^/]+)\/save-as-role$/;

export const handleRoleFromAgentRoute: RouteHandler = async (method, url, req, res, ctx, role) => {
  const match = method === "POST" ? PATH.exec(url.pathname) : null;
  if (!match) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role === "agent") { json(403, { error: "Only the user saves an agent as a role" }); return true; }
  const body = await safeParseBody(req) as { name?: unknown } | null;
  try {
    const saved = roleFromPersonalAgent(decodeURIComponent(match[1]), body?.name, ctx.agentTemplateStore);
    ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
    json(200, { role: saved });
  } catch (e) {
    if (!(e instanceof PersonalAgentError)) throw e;
    json(e.status, { error: e.message });
  }
  return true;
};

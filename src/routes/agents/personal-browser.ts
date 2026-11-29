// A personal agent's browser over HTTP: the Browser section of its settings.
// Thin: the rules are in agents/personal-browser.ts and personal-browser-admin.ts.
//
// GET  /api/personal-agents/<id>/browser              → whose sign-ins it carries, the sites
//                                                       those are signed in to, the sites taken
//                                                       away from it, and the services it still
//                                                       reaches although their connector is off
// POST /api/personal-agents/<id>/browser/sign-out     { site } → sign its own profile out of one site
// POST /api/personal-agents/<id>/browser/sign-out-all → sign its own profile out of everything
//
// Whose sign-ins it carries, and the sites taken away from it on the shared
// ones, are part of the agent (PATCH /api/personal-agents/<id>, personal.ts).
// Everything here is the user's alone.
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { isPersonalAgent } from "../../agents/personal.js";
import { agentBrowserState, signAgentOut } from "../../agents/personal-browser-admin.js";
import { PERSONAL_AGENTS_CHANGED_FRAME } from "../../agents/personal-agent-save.js";

const ROUTE = /^\/api\/personal-agents\/([^/]+)\/browser(?:\/(sign-out|sign-out-all))?$/;

export const handlePersonalAgentBrowserRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const match = ROUTE.exec(url.pathname);
  // GET reads the state; POST is one of the two sign-outs.
  if (!match || (method !== "GET" && method !== "POST") || (method === "GET") !== (match[2] === undefined)) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role === "agent") { json(403, { error: "An agent's browser is the user's to see and change" }); return true; }
  const template = ctx.agentTemplateStore.get(decodeURIComponent(match[1]));
  if (!isPersonalAgent(template)) { json(404, { error: "No such agent" }); return true; }
  if (method === "GET") { json(200, await agentBrowserState(template)); return true; }
  const body = await safeParseBody(req) as Record<string, unknown> | null;
  if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
  const result = await signAgentOut(template, match[2] === "sign-out-all" ? "everything" : { site: body.site });
  if (!result.ok) { json(result.status, { error: result.error }); return true; }
  ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
  json(200, result);
  return true;
};

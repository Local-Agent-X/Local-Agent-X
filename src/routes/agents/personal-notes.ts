// A personal agent's notes over HTTP: the Notes section of its settings.
//
// GET /api/personal-agents/<id>/notes → { notes }   the text as stored
// PUT /api/personal-agents/<id>/notes { notes }     the user's own edit of the whole text; "" removes them
//
// The user's alone: an agent adds to its own notes with its agent_note tool,
// through the memory promotion gate, never from here. A write is checked like
// every memory write (memory/agent-notes.ts) and tells the open tabs.
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { isPersonalAgent } from "../../agents/personal.js";
import { AGENT_NOTES_MAX_CHARS, agentNotesText, replaceAgentNotes } from "../../memory/agent-notes.js";
import { PERSONAL_AGENTS_CHANGED_FRAME } from "../../agents/personal-agent-save.js";

const ROUTE = /^\/api\/personal-agents\/([^/]+)\/notes$/;

export const handlePersonalAgentNotesRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const match = ROUTE.exec(url.pathname);
  if (!match || (method !== "GET" && method !== "PUT")) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role === "agent") { json(403, { error: "An agent's notes are read and edited here by the user only" }); return true; }
  const template = ctx.agentTemplateStore.get(decodeURIComponent(match[1]));
  if (!isPersonalAgent(template)) { json(404, { error: "No such agent" }); return true; }
  if (method === "GET") { json(200, { notes: agentNotesText(template.id), max: AGENT_NOTES_MAX_CHARS }); return true; }
  const body = await safeParseBody(req) as Record<string, unknown> | null;
  if (body === null || typeof body.notes !== "string") { json(400, { error: "notes is the text to keep" }); return true; }
  try {
    const notes = await replaceAgentNotes(template.id, body.notes);
    ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
    json(200, { notes });
  } catch (e) {
    // Too long, or text the memory gate reads as an injected instruction.
    json(400, { error: `The notes were not saved: ${(e as Error).message}` });
  }
  return true;
};

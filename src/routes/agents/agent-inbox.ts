// An agent's notes (agents/agent-inbox.ts), as the user sees and leaves them:
//   GET    /api/personal-agents/<id>/inbox           the notes left for it and the ones it left
//   POST   /api/personal-agents/<id>/inbox           {text, urgent?} a note from the user
//   DELETE /api/personal-agents/<id>/inbox/<noteId>  remove one
// The user's only: an agent leaves notes with leave_note, never here. An urgent
// note from the user starts the agent now, as an agent's urgent note does.
// Every write tells the open tabs (`settings_changed {personalAgents}`).
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { agentInbox, NOTE_MAX } from "../../agents/agent-inbox.js";
import { isPersonalAgent, PersonalAgentError } from "../../agents/personal.js";
import { PERSONAL_AGENTS_CHANGED_FRAME } from "../../agents/personal-agent-save.js";
import { startForNote } from "../../agents/personal-runs.js";
import { noteWokenRun, URGENT_NOTE_TASK } from "../../agents/leave-note-tool.js";

const PATH = /^\/api\/personal-agents\/([^/]+)\/inbox(?:\/([^/]+))?$/;

export const handleAgentInboxRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const match = PATH.exec(url.pathname);
  if (!match) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role !== "operator") { json(403, { error: "An agent's notes are the user's to read and leave here" }); return true; }
  const agentId = decodeURIComponent(match[1]);
  const noteId = match[2] ? decodeURIComponent(match[2]) : null;
  if (!isPersonalAgent(ctx.agentTemplateStore.get(agentId))) { json(404, { error: "No such agent" }); return true; }
  const inbox = agentInbox();

  if (method === "GET" && !noteId) {
    json(200, { ...inbox.of(agentId), unread: inbox.unreadCount(agentId) });
    return true;
  }
  if (method === "DELETE" && noteId) {
    const removed = inbox.remove(noteId);
    if (removed) ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
    json(removed ? 200 : 404, removed ? { ok: true } : { error: "No such note" });
    return true;
  }
  if (method !== "POST" || noteId) return false;
  const body = await safeParseBody(req) as Record<string, unknown> | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) { json(400, { error: "Write the note" }); return true; }
  if (text.length > NOTE_MAX) { json(400, { error: `Keep the note under ${NOTE_MAX} characters` }); return true; }
  const urgent = body?.urgent === true;
  const note = inbox.leave({ to: agentId, from: { kind: "user", name: "You" }, text, urgent });
  let started = false;
  if (urgent) {
    try { noteWokenRun(startForNote(agentId, URGENT_NOTE_TASK).runSession); started = true; } catch (e) {
      if (!(e instanceof PersonalAgentError)) throw e;
    }
  }
  ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
  json(200, { note, started });
  return true;
};

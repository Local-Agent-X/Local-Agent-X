// A personal agent's picture over HTTP (agents/personal-avatar.ts).
//
// GET    /api/personal-agents/<id>/avatar          → the picture (cached by the
//                                                   version in the agent's `avatar`)
// PUT    /api/personal-agents/<id>/avatar { image } → { avatar }  a data URL or base64
//                                                   of a PNG, JPEG or WebP, 1.5 MB at most
// DELETE /api/personal-agents/<id>/avatar          → its icon is drawn again
//
// Reading it is anyone's who can read the agent list; setting and removing it
// is the user's alone, and tells the open tabs and the phone.

import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { isPersonalAgent } from "../../agents/personal.js";
import { readAvatar, removeAvatar, saveAvatar } from "../../agents/personal-avatar.js";
import { PERSONAL_AGENTS_CHANGED_FRAME } from "../../agents/personal-agent-save.js";

const ROUTE = /^\/api\/personal-agents\/([^/]+)\/avatar$/;

export const handlePersonalAgentAvatarRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const match = ROUTE.exec(url.pathname);
  if (!match || (method !== "GET" && method !== "PUT" && method !== "DELETE")) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const id = decodeURIComponent(match[1]);
  if (!isPersonalAgent(ctx.agentTemplateStore.get(id))) { json(404, { error: "No such agent" }); return true; }
  if (method === "GET") {
    const avatar = readAvatar(id);
    if (!avatar) { json(404, { error: "It has no picture" }); return true; }
    // The URL carries the version, so a new picture is a new URL.
    res.writeHead(200, { "Content-Type": avatar.type, "Content-Length": avatar.bytes.length, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
    res.end(avatar.bytes);
    return true;
  }
  if (role === "agent") { json(403, { error: "An agent's picture is the user's to set" }); return true; }
  if (method === "DELETE") {
    removeAvatar(id);
    ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
    json(200, { ok: true });
    return true;
  }
  let body: Record<string, unknown> | null;
  try { body = await safeParseBody(req); } catch { json(413, { error: "The picture is too big" }); return true; }
  if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
  const saved = await saveAvatar(id, body.image);
  if ("error" in saved) { json(400, { error: saved.error }); return true; }
  ctx.broadcastAll(PERSONAL_AGENTS_CHANGED_FRAME);
  json(200, { avatar: saved.version });
  return true;
};

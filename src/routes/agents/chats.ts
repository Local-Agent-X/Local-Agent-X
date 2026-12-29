import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, readBody } from "../../server-utils.js";

export const handleChatStatusRoutes: RouteHandler = async (method, url, req, res, ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === "/api/chats/active") {
    json(200, { active: ctx.chatWs.getActiveChats() }); return true;
  }
  if (method === "POST" && url.pathname === "/api/chats/stop") {
    let body: Record<string, unknown>;
    try { body = JSON.parse(await readBody(req)); } catch { json(400, { error: "Invalid JSON" }); return true; }
    const sid = String(body.sessionId || "");
    if (!sid) { json(400, { error: "sessionId required" }); return true; }
    const stopped = ctx.chatWs.stopChat(sid);
    // Stop the turn that holds the chat too, as the WS stop handler does: the
    // next message waits for it to end, a few seconds at most, and is not refused.
    let lockAborted = false;
    try {
      const { stopTurn } = await import("../../session/turn-lock.js");
      lockAborted = stopTurn(sid);
    } catch {}
    json(200, { ok: true, stopped: sid, wasActive: stopped, turnLockAborted: lockAborted }); return true;
  }
  // Active-turn status probe. Frontend hits this to show "agent is working —
  // iteration 5, last tool: bash, 42s elapsed" instead of a bare spinner.
  if (method === "GET" && url.pathname.match(/^\/api\/chats\/[^/]+\/status$/)) {
    const sid = decodeURIComponent(url.pathname.split("/")[3]);
    try {
      const { getActiveTurn } = await import("../../session/turn-lock.js");
      const turn = getActiveTurn(sid);
      json(200, { active: turn !== null, turn });
    } catch { json(200, { active: false, turn: null }); }
    return true;
  }

  return false;
};

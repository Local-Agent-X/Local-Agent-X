// Telegram's one route of its own: a message sent as the user. Settings
// (status, connect, disconnect, owner) are the shared bot-channel routes in
// bot-channels.ts. An agent reaches this send only through telegram_send
// (rbac-agent-denials.ts).

import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody, safeErrorMessage } from "../../server-utils.js";

export const handleTelegramRoutes: RouteHandler = async (method, url, req, res, ctx, _role) => {
  if (method !== "POST" || url.pathname !== "/api/telegram/send") return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  try {
    const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    const { chatId, message: msg } = body as { chatId?: string; message?: string };
    if (!chatId || !msg) { json(400, { error: "chatId and message are required" }); return true; }
    json(await ctx.telegramBridge.sendMessage(chatId, msg) ? 200 : 500, { ok: true });
  } catch (e) { json(500, { error: safeErrorMessage(e) }); }
  return true;
};

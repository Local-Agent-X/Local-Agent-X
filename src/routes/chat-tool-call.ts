/**
 * One tool call of a chat, for its card (public/js/chat-tool-call-view.js).
 *
 * GET  /api/chat-tool-call?session=<id>&call=<toolCallId> — the call's name,
 * its arguments and its whole result, as the session keeps them. The chat
 * stream and the reload projection cut a result to 500 characters
 * (memory/session-ui-projection.ts), so the card's "Show all output" reads
 * it here; the end of a test run or a long error was out of reach (2026-12-11).
 *
 * POST /api/chat-tool-call/background?session=<id> — every shell command the
 * chat is waiting on moves to the background and keeps running
 * (tools/shell-handoff.ts sendNow, the same move a message sent mid-command
 * makes). The card's "Run in background" button.
 */
import type { RouteHandler } from "../server-context.js";
import { isValidSessionId, jsonResponse } from "../server-utils.js";
import { sendNow } from "../tools/shell-handoff.js";
import { displayCopy } from "../session/display-copy.js";

type Row = { role?: string; tool_call_id?: string; content?: unknown; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : "")).join("");
}

/** Pure: the call `callId` in `messages`: its name and arguments, and its result once there is one. */
export function findToolCall(messages: readonly Row[], callId: string): { name: string; args: string; result: string | null } | null {
  let call: { name: string; args: string } | null = null;
  for (const m of messages) {
    if (!call && m.role === "assistant") {
      const tc = (m.tool_calls ?? []).find((t) => t.id === callId);
      if (tc) call = { name: tc.function?.name ?? "", args: tc.function?.arguments ?? "" };
    } else if (call && m.role === "tool" && m.tool_call_id === callId) {
      return { ...call, result: textOf(m.content) };
    }
  }
  return call ? { ...call, result: null } : null;
}

export const handleChatToolCallRoute: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== "/api/chat-tool-call" && url.pathname !== "/api/chat-tool-call/background") return false;
  const background = url.pathname.endsWith("/background");
  if (method !== (background ? "POST" : "GET")) return false;
  const id = url.searchParams.get("session") ?? "";
  if (!isValidSessionId(id)) {
    jsonResponse(res, 400, { error: "Invalid session ID" }, req);
    return true;
  }
  if (background) {
    if (role === "agent" || role === "readonly") {
      jsonResponse(res, 403, { error: "Only the owner moves a command to the background from its card." }, req);
      return true;
    }
    const moved = sendNow(id, "by-hand");
    // The command is now a background program: every tab's Overview lists it.
    if (moved > 0) ctx.broadcastAll({ type: "settings_changed", settings: { processes: true } });
    jsonResponse(res, 200, { moved }, req);
    return true;
  }
  const callId = url.searchParams.get("call") ?? "";
  const found = callId ? findToolCall((ctx.sessionStore.load(id)?.messages ?? []) as Row[], callId) : null;
  if (!found) {
    jsonResponse(res, 404, { error: "No such tool call in this chat" }, req);
    return true;
  }
  jsonResponse(res, 200, displayCopy(found), req);
  return true;
};

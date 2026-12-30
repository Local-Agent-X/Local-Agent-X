// One tool call of a chat for its card: its whole result (the stream cuts it
// at 500 characters), and the card's "Run in background" (2026-12-11).
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../server-context.js";

const sendNow = vi.fn(() => 1);
vi.mock("../tools/shell-handoff.js", () => ({ sendNow }));
const { handleChatToolCallRoute, findToolCall } = await import("./chat-tool-call.js");

const broadcastAll = vi.fn();
const long = "x".repeat(5000);
const messages = [
  { role: "user", content: "run it" },
  { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{\"command\":\"npm test\"}" } }] },
  { role: "tool", tool_call_id: "c1", content: long },
];

async function ask(path: string, opts: { method?: string; role?: string } = {}) {
  let status = 0;
  let body = "";
  const res = { writeHead(code: number) { status = code; return res; }, setHeader() {}, end(b: string) { body = b; } } as unknown as ServerResponse;
  const ctx = { broadcastAll, sessionStore: { load: (id: string) => (id === "chat-a" ? { id, messages } : null) } } as unknown as ServerContext;
  const handled = await handleChatToolCallRoute(opts.method ?? "GET", new URL(`http://127.0.0.1${path}`), { headers: {} } as IncomingMessage, res, ctx, (opts.role ?? "operator") as never);
  return handled ? { status, body: JSON.parse(body) as Record<string, unknown> } : null;
}

describe("GET /api/chat-tool-call", () => {
  it("is the call's name, arguments and whole result", async () => {
    expect((await ask("/api/chat-tool-call?session=chat-a&call=c1"))?.body).toEqual({ name: "bash", args: "{\"command\":\"npm test\"}", result: long });
  });

  it("is a running call without its result, and 404 for a call the chat never made", async () => {
    expect(findToolCall(messages.slice(0, 2), "c1")).toEqual({ name: "bash", args: "{\"command\":\"npm test\"}", result: null });
    expect((await ask("/api/chat-tool-call?session=chat-a&call=nope"))?.status).toBe(404);
    expect((await ask("/api/chat-tool-call?session=chat-b&call=c1"))?.status).toBe(404);
    expect((await ask("/api/chat-tool-call?session=..%2Fx&call=c1"))?.status).toBe(400);
  });
});

describe("POST /api/chat-tool-call/background", () => {
  it("moves the chat's waiting commands to the background, and every tab hears it", async () => {
    broadcastAll.mockClear();
    expect((await ask("/api/chat-tool-call/background?session=chat-a", { method: "POST" }))?.body).toEqual({ moved: 1 });
    expect(sendNow).toHaveBeenCalledWith("chat-a", "by-hand");
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { processes: true } });
  });

  it("is the owner's, never the agent's, and only a POST", async () => {
    sendNow.mockClear();
    expect((await ask("/api/chat-tool-call/background?session=chat-a", { method: "POST", role: "agent" }))?.status).toBe(403);
    expect(sendNow).not.toHaveBeenCalled();
    expect(await ask("/api/chat-tool-call/background?session=chat-a")).toBeNull();
    expect(await ask("/api/chat-tool-call?session=chat-a&call=c1", { method: "POST" })).toBeNull();
  });
});

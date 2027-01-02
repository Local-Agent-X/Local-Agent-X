/**
 * What each chat is doing now, as the phone and the windows are told: a turn runs in
 * it, or an approval card waits in it. The list (GET /api/sessions) says it as it is
 * read and the active_chats frame keeps it current, from the same two owners.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { ServerContext } from "../src/server-context.js";

const { clients, activeChats } = await import("../src/chat-ws/state.js");
const { broadcastActiveChats } = await import("../src/chat-ws/broadcast.js");
const { getApprovalManager, onApprovalAsked, onApprovalSettled } = await import("../src/approval-manager.js");
const { Handler } = await import("../src/agency/handler.js");
const { handleSessionRoutes } = await import("../src/routes/sessions.js");

const running = (id: string) => activeChats.set(id, { sessionId: id, events: [], abortController: new AbortController(), startedAt: 1, done: false } as never);
const ask = (sessionId: string) => getApprovalManager().requestApprovalDetailed({
  toolName: "delete_file", toolCallId: `call-${sessionId}`, sessionId, context: "Delete it?", args: { path: `${sessionId}.txt` }, asks: [], emit: () => {},
});

async function listed(ids: string[]): Promise<Record<string, string>> {
  let body = "";
  const res = { writeHead: () => res, end: (chunk?: string) => { body = chunk ?? body; return res; } };
  const ctx = { sessionStore: { list: () => ids.map((id) => ({ id, title: id, updatedAt: 1, messageCount: 0 })) } } as unknown as ServerContext;
  await handleSessionRoutes("GET", new URL("http://127.0.0.1/api/sessions"), { headers: {} } as never, res as never, ctx, "operator");
  return Object.fromEntries((JSON.parse(body) as Array<{ id: string; activity: string }>).map((row) => [row.id, row.activity]));
}

describe("what a chat is doing", () => {
  const ids = ["chat-a", "chat-b", "chat-c"];
  const off: Array<() => void> = [];
  afterEach(() => {
    for (const id of [...ids, "eval_x"]) getApprovalManager().clearSession(id);
    off.splice(0).forEach((stop) => stop());
    clients.clear();
    activeChats.clear();
  });

  it("is on every row of the list, a waiting card before the turn it holds up", async () => {
    running("chat-a");
    running("chat-b");
    void ask("chat-b");
    await vi.waitFor(async () => expect(await listed(ids)).toEqual({ "chat-a": "working", "chat-b": "approval", "chat-c": "idle" }));
    activeChats.get("chat-a")!.done = true;
    getApprovalManager().clearSession("chat-b");
    expect(await listed(ids)).toEqual({ "chat-a": "idle", "chat-b": "working", "chat-c": "idle" });
  });

  it("is an approval where its worker asks, or a worker of that one, and nowhere once it is answered", async () => {
    Handler.resetInstance();
    const handler = Handler.getInstance();
    const run = (name: string, more: object) => `agent-${handler.attachExternalRun({ name, role: "code", task: "t", ...more }).agentId}`;
    const worker = run("worker", { parentSessionId: "chat-a" });
    const below = run("its own", { parentSessionId: worker });
    run("Steve", { parentSessionId: "chat-a", runSessionId: "chat-c" });
    try {
      for (const [asking, rows] of [
        [worker, { "chat-a": "approval", "chat-b": "idle", "chat-c": "idle" }],
        [below, { "chat-a": "approval", "chat-b": "idle", "chat-c": "idle" }],
        ["chat-c", { "chat-a": "idle", "chat-b": "idle", "chat-c": "approval" }], // a chat a run borrowed has a row of its own
      ] as const) {
        void ask(asking);
        await vi.waitFor(async () => expect(await listed(ids)).toEqual(rows));
        getApprovalManager().clearSession(asking);
        expect(await listed(ids)).toEqual({ "chat-a": "idle", "chat-b": "idle", "chat-c": "idle" });
      }
    } finally {
      for (const id of [worker, below]) getApprovalManager().clearSession(id);
      Handler.resetInstance();
    }
  });

  it("is told to every client as a card goes up and as it settles, never for a run no list shows", async () => {
    const frames: Array<{ type: string; sessionIds: string[]; waitingIds: string[] }> = [];
    clients.set({ readyState: 1, send: (text: string) => { frames.push(JSON.parse(text)); } } as unknown as WebSocket, new Set());
    off.push(onApprovalAsked(broadcastActiveChats), onApprovalSettled(broadcastActiveChats));
    running("chat-a");
    const answer = ask("chat-a");
    await vi.waitFor(() => expect(frames.at(-1)).toEqual({ type: "active_chats", sessionIds: ["chat-a"], waitingIds: ["chat-a"] }));
    getApprovalManager().resolveApproval(getApprovalManager().soleCardForSession("chat-a")!, true);
    expect((await answer).approved).toBe(true);
    expect(frames.at(-1)).toEqual({ type: "active_chats", sessionIds: ["chat-a"], waitingIds: [] });
    void ask("eval_x");
    await vi.waitFor(() => expect(frames).toHaveLength(3));
    expect(frames.at(-1)!.waitingIds).toEqual([]);
  });
});

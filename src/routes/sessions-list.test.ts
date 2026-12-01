// GET /api/sessions: a personal agent's standing chat says whose it is, so the
// phone's drawer files it under the agent; a run's or an app's thread does not.
// A room's chat says which room it is, so the phone lists it with the agents.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerContext } from "../server-context.js";
import { handleSessionRoutes } from "./sessions.js";
import { _setAgentBindingsForTest, createAgentBindingStore } from "../session/agent-binding.js";
import { _setRoomStoreForTest, createRoomStore } from "../rooms/room-store.js";

type Args = Parameters<typeof handleSessionRoutes>;

async function list(rows: Array<{ id: string; title: string }>): Promise<Array<{ id: string; agentId?: string; roomId?: string }>> {
  const res = { status: 0, body: "", writeHead(status: number) { res.status = status; return res; }, end(chunk?: string) { if (chunk) res.body = chunk; return res; } };
  const ctx = { sessionStore: { list: () => rows.map((row) => ({ ...row, updatedAt: 1, messageCount: 0 })) } } as unknown as ServerContext;
  await handleSessionRoutes("GET", new URL("http://127.0.0.1/api/sessions"), { headers: {} } as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
  expect(res.status).toBe(200);
  return JSON.parse(res.body);
}

describe("GET /api/sessions", () => {
  afterEach(() => { _setAgentBindingsForTest(null); _setRoomStoreForTest(null); });

  it("marks a room's chat with its room, and no other chat", async () => {
    const rooms = createRoomStore(join(mkdtempSync(join(tmpdir(), "lax-session-list-rooms-")), "rooms.json"));
    _setRoomStoreForTest(rooms);
    const room = rooms.create({ chatId: "chat-room", title: "Shop week", members: ["tpl-steve"] });
    const rows = await list([{ id: "chat-room", title: "# Shop week" }, { id: "chat-plain", title: "Groceries" }]);
    expect(rows.find((r) => r.id === "chat-room")?.roomId).toBe(room.id);
    expect(rows.find((r) => r.id === "chat-plain")).not.toHaveProperty("roomId");
  });

  it("marks an agent's standing chat with its agent and leaves every other chat unmarked", async () => {
    const bindings = createAgentBindingStore(join(mkdtempSync(join(tmpdir(), "lax-session-list-")), "bindings.json"));
    _setAgentBindingsForTest(bindings);
    bindings.set("chat-steve", "tpl-steve");
    bindings.setAppThread("chat-app-thread", "tpl-steve", "calendar");
    const rows = await list([{ id: "chat-steve", title: "Steve" }, { id: "chat-app-thread", title: "Calendar" }, { id: "chat-plain", title: "Groceries" }]);
    expect(rows.find((r) => r.id === "chat-steve")?.agentId).toBe("tpl-steve");
    expect(rows.find((r) => r.id === "chat-app-thread")).not.toHaveProperty("agentId");
    expect(rows.find((r) => r.id === "chat-plain")).not.toHaveProperty("agentId");
  });
});

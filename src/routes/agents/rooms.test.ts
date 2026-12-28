/**
 * The room routes: only the user makes, changes or removes a room; a room is
 * made with its chat and only of the user's own agents; every write tells the
 * tabs. And a message in a room's chat goes to the room, not the main agent.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "../../rbac.js";
import type { ServerContext } from "../../server-context.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-room-routes-"));

const { AgentTemplateStore } = await import("../../agent-store/index.js");
const personal = await import("../../agents/personal.js");
const { createRoomStore, _setRoomStoreForTest, roomStore } = await import("../../rooms/room-store.js");
const { handleRoomRoutes, ROOMS_CHANGED_FRAME } = await import("./rooms.js");
const { roomDeps, takeRoomMessage } = await import("../../rooms/room-message.js");
const { isAppWritten } = await import("../../harness-rows.js");
const { messageProvenance } = await import("../../memory/session-message-provenance.js");

type Args = Parameters<typeof handleRoomRoutes>;
interface Session { id: string; title: string; messages: Array<{ role: string; content: string }>; createdAt: number; updatedAt: number }

const store = AgentTemplateStore.getInstance();
const broadcastAll = vi.fn();
const saved = new Map<string, Session>();
const ctx = {
  agentTemplateStore: store,
  broadcastAll,
  saveSession: vi.fn(async (session: Session) => { saved.set(session.id, session); }),
  flushSession: vi.fn(async () => {}),
  getOrCreateSession: (id: string) => saved.get(id) ?? { id, title: "", messages: [], createdAt: 0, updatedAt: 0 },
} as unknown as ServerContext;

async function call(method: string, path: string, body: Record<string, unknown> | undefined, role: Role = "operator") {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = {
    status: 0,
    body: "",
    writeHead(status: number) { res.status = status; return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  const handled = await handleRoomRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, role);
  return { handled, status: res.status, body: (res.body ? JSON.parse(res.body) : {}) as { error?: string; room?: { id: string; chatId: string; title: string; members: string[]; hopLimit: number }; rooms?: unknown[] } };
}

let bob = "";
let dotty = "";

beforeEach(() => {
  _setRoomStoreForTest(createRoomStore(join(mkdtempSync(join(tmpdir(), "lax-rooms-")), "rooms.json")));
  bob = personal.createPersonalAgent({ name: "Bob", job: "Answers supplier mail.", chatId: "chat-bob-rooms" }).id;
  dotty = personal.createPersonalAgent({ name: "Dotty", job: "Runs the calendar.", chatId: "chat-dotty-rooms" }).id;
  broadcastAll.mockClear();
  saved.clear();
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) personal.deletePersonalAgent(template.id);
  _setRoomStoreForTest(null);
});

describe("/api/rooms", () => {
  it("makes a room with its own chat, of the user's agents, and tells the tabs", async () => {
    const { status, body } = await call("POST", "/api/rooms", { title: "# Shop week", members: [bob, dotty] });
    expect(status).toBe(200);
    expect(body.room).toMatchObject({ title: "Shop week", members: [bob, dotty], hopLimit: 3 });
    expect(saved.get(body.room!.chatId)?.title).toBe("# Shop week");
    expect(broadcastAll).toHaveBeenCalledWith(ROOMS_CHANGED_FRAME);
    expect(broadcastAll).toHaveBeenCalledWith(expect.objectContaining({ type: "chat_list_changed" }));
    expect((await call("GET", "/api/rooms", undefined)).body.rooms).toHaveLength(1);
  });

  it("makes a room with only a goal, and a daily cap of the user's choosing", async () => {
    const { status, body } = await call("POST", "/api/rooms", { title: "Sale", goal: "Get the shop ready for the sale", members: [], dailyTokenCap: 250_000 });
    expect(status).toBe(200);
    expect(body.room).toMatchObject({ goal: "Get the shop ready for the sale", members: [], dailyTokenCap: 250_000 });
    expect((await call("POST", "/api/rooms", { title: "Tiny", goal: "x", dailyTokenCap: 50 })).status).toBe(400);
  });

  it("keeps a helper as an agent of the user's own: its own chat, its role's instructions, a member of the room", async () => {
    const made = (await call("POST", "/api/rooms", { title: "Sale", goal: "Get ready", members: [bob] })).body.room!;
    const helper = roomStore().addHelper(made.id, { name: "Price checker", roleId: "builtin-researcher", job: "Compares our sale prices with the other shops" })!;
    expect((await call("POST", `/api/rooms/${made.id}/helpers/${helper.id}/keep`, {}, "agent")).status).toBe(403);
    const kept = await call("POST", `/api/rooms/${made.id}/helpers/${helper.id}/keep`, {});
    expect(kept.status).toBe(200);
    const agent = (kept.body as unknown as { agent: { id: string; name: string; chatId: string; instructions: string } }).agent;
    expect(agent.name).toBe("Price checker");
    expect(agent.instructions).toBe(store.get("builtin-researcher")!.systemPrompt);
    expect(saved.has(agent.chatId)).toBe(true);
    const room = roomStore().get(made.id)!;
    expect(room.helpers).toEqual([]);
    expect(room.members).toEqual([bob, agent.id]);
    expect((await call("POST", `/api/rooms/${made.id}/helpers/${helper.id}/keep`, {})).status).toBe(404);
  });

  it("refuses a room with no name, no agents, someone who is not the user's agent, or a hand-off limit out of range", async () => {
    expect((await call("POST", "/api/rooms", { title: " ", members: [bob] })).status).toBe(400);
    expect((await call("POST", "/api/rooms", { title: "Empty", members: [] })).status).toBe(400);
    expect((await call("POST", "/api/rooms", { title: "Odd", members: [bob, "builtin-coder"] })).body.error).toMatch(/Not one of your agents: builtin-coder/);
    expect((await call("POST", "/api/rooms", { title: "Busy", members: [bob], hopLimit: 99 })).status).toBe(400);
    expect(roomStore().list()).toEqual([]);
  });

  it("changes and removes a room; the chat stays", async () => {
    const made = (await call("POST", "/api/rooms", { title: "Shop week", members: [bob] })).body.room!;
    const changed = await call("PATCH", `/api/rooms/${made.id}`, { members: [bob, dotty], hopLimit: 5 });
    expect(changed.body.room).toMatchObject({ members: [bob, dotty], hopLimit: 5, title: "Shop week" });
    expect((await call("DELETE", `/api/rooms/${made.id}`, undefined)).status).toBe(200);
    expect(roomStore().list()).toEqual([]);
    expect(saved.has(made.chatId)).toBe(true);
    expect((await call("DELETE", `/api/rooms/${made.id}`, undefined)).status).toBe(404);
  });

  it("is the user's: an agent can list rooms but not make, change or remove one", async () => {
    expect((await call("POST", "/api/rooms", { title: "Mine", members: [bob] }, "agent")).status).toBe(403);
    expect((await call("GET", "/api/rooms", undefined, "agent")).status).toBe(200);
  });

  it("an agent that is deleted leaves its rooms", async () => {
    const made = (await call("POST", "/api/rooms", { title: "Shop week", members: [bob, dotty] })).body.room!;
    roomStore().leaveAll(bob);
    expect(roomStore().get(made.id)!.members).toEqual([dotty]);
  });
});

describe("a message in a room's chat", () => {
  it("that @mentions an agent is written to the room and ends the sender's turn, without the main agent", async () => {
    const made = (await call("POST", "/api/rooms", { title: "Shop week", members: [bob] })).body.room!;
    const taken = vi.fn();
    expect(await takeRoomMessage(ctx, made.chatId, "@Bob morning", taken)).toBe(true);
    expect(taken).toHaveBeenCalledOnce();
    expect(saved.get(made.chatId)!.messages[0]).toEqual({ role: "user", content: "@Bob morning" });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "history_changed", sessionId: made.chatId });
  });

  it("keeps the id it was sent under", async () => {
    const made = (await call("POST", "/api/rooms", { title: "Shop week", members: [bob] })).body.room!;
    await takeRoomMessage(ctx, made.chatId, "@Bob morning", vi.fn(), { clientMessageId: "cid-1" });
    expect(messageProvenance(saved.get(made.chatId)!.messages[0])?.sentIds).toEqual({ clientMessageId: "cid-1" });
  });

  it("keeps who wrote it", async () => {
    const made = (await call("POST", "/api/rooms", { title: "Shop week", members: [bob] })).body.room!;
    await takeRoomMessage(ctx, made.chatId, "@Bob go ahead", vi.fn(), undefined, { who: "button" });
    expect(saved.get(made.chatId)!.messages[0]).toEqual({ role: "user", content: "@Bob go ahead", _sentBy: { who: "button" } });
  });

  it("that @mentions no one is left to the turn: the main agent leads the room", async () => {
    const made = (await call("POST", "/api/rooms", { title: "Shop week", goal: "Get ready for the sale", members: [] })).body.room!;
    const taken = vi.fn();
    expect(await takeRoomMessage(ctx, made.chatId, "what's left to do?", taken)).toBe(false);
    expect(taken).not.toHaveBeenCalled();
    expect(saved.get(made.chatId)!.messages).toEqual([]);
  });

  it("an agent's reply posted there is not the words of the main agent, whose chat it is", async () => {
    const made = (await call("POST", "/api/rooms", { title: "Shop week", members: [bob] })).body.room!;
    await takeRoomMessage(ctx, made.chatId, "@Bob morning", vi.fn());
    await roomDeps(ctx).post(made.chatId, "**Bob:** Shall I clear `old-tags`?");
    const rows = saved.get(made.chatId)!.messages as unknown as Parameters<typeof isAppWritten>[0][];
    expect([rows[0], rows.at(-1)!].map((m) => [m.role, isAppWritten(m)])).toEqual([["user", false], ["assistant", true]]);
  });

  it("any other chat's is left to the main agent", async () => {
    const taken = vi.fn();
    expect(await takeRoomMessage(ctx, "chat-ordinary", "hello", taken)).toBe(false);
    expect(taken).not.toHaveBeenCalled();
  });
});

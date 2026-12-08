// The room's lead (room-lead.ts): the user's main agent, in a room's chat, is
// told the room's goal and team, gets its two tools there and nowhere else,
// asks several of the team at once, and brings in roles as helpers; a role the
// user keeps bringing in is suggested as an agent of their own.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../types.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-room-lead-"));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const personal = await import("../agents/personal.js");
const { createRoomStore, _setRoomStoreForTest } = await import("./room-store.js");
const { createRoomTools, roomBrief, roomToolNamesFor } = await import("./room-lead.js");
type Deps = import("./room-turn.js").RoomDeps;

const store = AgentTemplateStore.getInstance();
let rooms: ReturnType<typeof createRoomStore>;
let bob = "";
let dotty = "";
let roomId = "";
let tools: ToolDefinition[];
const started: Array<{ id: string; task: string; delegation?: unknown }> = [];

function deps(): Deps {
  return {
    rooms,
    agents: () => personal.listPersonalAgents().map(({ id, name }) => ({ id, name })),
    start: (_room, id, task, _fromAgent, delegation) => { started.push({ id, task, delegation }); return { runId: `run-${started.length}` }; },
    tokensOf: () => 1000,
    runSession: (runId) => `agent-${runId}`,
    outcome: async (runId) => ({ succeeded: true, text: `answer from ${runId}` }),
    carry: () => {},
    history: () => [],
    post: async () => {},
    handOff: () => {},
  };
}

const call = (name: string, args: Record<string, unknown>, sessionId = "chat-lead-room") =>
  tools.find((t) => t.name === name)!.execute({ ...args, _sessionId: sessionId });

beforeEach(() => {
  rooms = createRoomStore(join(mkdtempSync(join(tmpdir(), "lax-lead-rooms-")), "rooms.json"));
  _setRoomStoreForTest(rooms);
  bob = personal.createPersonalAgent({ name: "Bob", job: "Answers supplier mail.", chatId: "chat-bob-lead" }).id;
  dotty = personal.createPersonalAgent({ name: "Dotty", job: "Runs the calendar.", chatId: "chat-dotty-lead" }).id;
  roomId = rooms.create({ chatId: "chat-lead-room", title: "Sale", goal: "Get the shop ready for Saturday's sale", members: [bob] }).id;
  started.length = 0;
  tools = createRoomTools(deps);
});

afterEach(() => {
  for (const template of store.list()) if (template.personal) personal.deletePersonalAgent(template.id);
  _setRoomStoreForTest(null);
});

describe("the room's lead", () => {
  it("has its tools in a room's chat, and in no other", () => {
    expect(roomToolNamesFor("chat-lead-room").sort()).toEqual(["room_add_helper", "room_ask"]);
    expect(roomToolNamesFor("chat-plain")).toEqual([]);
  });

  it("is told the goal, who is in the room, who could join, and the roles it can bring in", () => {
    const brief = roomBrief("chat-lead-room")!;
    expect(brief).toContain(`Goal: Get the shop ready for Saturday's sale`);
    expect(brief).toMatch(/agents in the room: Bob \(/);
    expect(brief).toMatch(/other agents \(asking one brings it into the room\): Dotty \(/);
    expect(brief).toMatch(/Roles you can bring in .*Researcher.*Designer/);
    expect(brief).not.toMatch(/Roles you can bring in[^\n]*\bBob\b/);
    expect(roomBrief("chat-plain")).toBeNull();
  });

  it("lists the roles in the order they ship, whichever was edited last", () => {
    const before = roomBrief("chat-lead-room")!;
    // Newest-edited-first would now put Designer ahead of Researcher.
    store.update("builtin-researcher", {});
    store.update("builtin-designer", {});
    const roleLine = (brief: string) => brief.split("\n").find((l) => l.includes("Roles you can bring in"));
    expect(roleLine(roomBrief("chat-lead-room")!)).toBe(roleLine(before));
    expect(roomBrief("chat-lead-room")).toMatch(/Roles you can bring in .*Researcher.*Designer/);
  });

  it("asks several at once, fences each answer as its words, and brings an outside agent in", async () => {
    const result = await call("room_ask", { agents: ["Bob", "dotty"], request: "What do you need from the other for Saturday?" });
    expect(result.isError).toBeFalsy();
    expect(started.map((s) => s.id).sort()).toEqual([bob, dotty].sort());
    // Each run carries the asking call's delegation, so who started the lead's work follows it.
    expect(started.every((s) => s.delegation && typeof s.delegation === "object")).toBe(true);
    expect(started[0].task).toMatch(/The user's main agent, which leads this room toward its goal, wrote to you there/);
    expect(result.content).toMatch(/Bob answered:/);
    expect(result.content).toMatch(/Dotty answered:/);
    expect(result.content).toMatch(/answer from run-/);
    expect(rooms.get(roomId)!.members.sort()).toEqual([bob, dotty].sort());
    expect(rooms.tokensToday(roomId)).toBe(2000);
  });

  it("refuses outside a room, and names who can be asked when a name is unknown", async () => {
    expect((await call("room_ask", { agents: ["Bob"], request: "hi" }, "chat-plain")).content).toMatch(/room's chat only/);
    const unknown = await call("room_ask", { agents: ["Zed"], request: "hi" });
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toMatch(/No agent or helper named zed\. The room can ask: Bob, Dotty/);
  });

  it("brings in a role as a helper, which can then be asked by its name here", async () => {
    const added = await call("room_add_helper", { role: "researcher", name: "Price checker", job: "Compare our sale prices with other shops" });
    expect(added.isError).toBeFalsy();
    const helper = rooms.get(roomId)!.helpers[0];
    expect(helper).toMatchObject({ name: "Price checker", roleId: "builtin-researcher" });
    await call("room_ask", { agents: ["Price checker"], request: "How do we compare?" });
    expect(started.at(-1)!.id).toBe(helper.id);
    expect(rooms.get(roomId)!.helpers[0].runs).toBe(1);
    expect((await call("room_add_helper", { role: "Researcher", name: "Bob", job: "x" })).content).toMatch(/already called Bob/);
    expect((await call("room_add_helper", { role: "Bob", job: "x" })).content).toMatch(/No role named "Bob"/);
  });

  it("suggests keeping a role the user has brought into several rooms", async () => {
    for (const chatId of ["chat-r2", "chat-r3"]) {
      const other = rooms.create({ chatId, title: chatId, members: [] });
      rooms.addHelper(other.id, { name: "Researcher", roleId: "builtin-researcher", job: "earlier" });
    }
    const third = await call("room_add_helper", { role: "Researcher", job: "Find suppliers" });
    expect(third.content).toMatch(/brought a Researcher into 3 rooms: tell them they can keep this one as an agent/);
  });
});

// A room's conversation (room-turn.ts): an agent answers only when @mentioned,
// as itself, framed by who wrote to it; what it read follows its answer; an
// agent @mentioned from outside joins; the word comes back to the user after
// the room's hand-off limit.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createRoomStore, type RoomStore } from "./room-store.js";
import { agentRow, enqueueRoomMessage, mentionsIn, runOne, runRoom, type RoomDeps } from "./room-turn.js";

const BOB = { id: "a-bob", name: "Bob" };
const DOTTY = { id: "a-dotty", name: "Dotty" };
const BOBBY = { id: "a-bobby", name: "Bobby" };
const STEVE = { id: "a-steve", name: "Steve" };

interface Fake {
  deps: RoomDeps;
  rooms: RoomStore;
  rows: Array<{ role: string; content: string }>;
  /** Each agent reply as it would be said on a call in the room. */
  said: Array<{ agentId: string; text: string }>;
  runs: Array<{ agentId: string; task: string; fromAgent: boolean }>;
  carried: string[];
  handOffs: string[];
}

/** A room with fake runs: each agent answers with what `replies` holds for it, in turn. */
function fake(replies: Record<string, Array<string | null>>, members = [BOB.id, DOTTY.id], hopLimit = 3, tokensPerRun = 0): Fake & { roomId: string } {
  const rooms = createRoomStore(join(mkdtempSync(join(tmpdir(), "lax-rooms-")), "rooms.json"));
  const room = rooms.create({ chatId: "chat-room-1", title: "Shop week", members, hopLimit });
  const rows: Array<{ role: string; content: string }> = [];
  const said: Fake["said"] = [];
  const runs: Fake["runs"] = [];
  const carried: string[] = [];
  const handOffs: string[] = [];
  const pending = new Map<string, string | null>();
  const deps: RoomDeps = {
    rooms,
    agents: () => [BOB, DOTTY, BOBBY, STEVE],
    start: (_room, agentId, task, fromAgent) => {
      runs.push({ agentId, task, fromAgent });
      const runId = `run-${runs.length}`;
      const queued = replies[agentId] ?? [];
      pending.set(runId, queued.length > 0 ? queued.shift()! : "Done.");
      return { runId };
    },
    tokensOf: () => tokensPerRun,
    runSession: (runId) => `agent-${runId}`,
    outcome: async (runId) => { const text = pending.get(runId); return text === null || text === undefined ? null : { succeeded: true, text }; },
    carry: (from, to, direction) => { carried.push(`${direction}:${from}->${to}`); },
    history: () => rows.map((row) => ({ ...row })),
    post: async (_chatId, content, spoken) => { rows.push({ role: "assistant", content }); if (spoken) said.push({ agentId: spoken.agent.id, text: spoken.text }); },
    handOff: (from, to) => { handOffs.push(`${from ?? "user"}->${to}`); },
  };
  return { deps, rooms, rows, said, runs, carried, handOffs, roomId: room.id };
}

/** The user's message, as the room has written it before its agents act. */
async function say(f: Fake & { roomId: string }, text: string): Promise<void> {
  f.rows.push({ role: "user", content: text });
  await runRoom(f.deps, f.roomId, { speaker: { kind: "user" }, text });
}

describe("who a message @mentions", () => {
  it("finds the agents in the order mentioned, the longest name first, and never the speaker", () => {
    const all = [BOB, DOTTY, BOBBY, STEVE];
    expect(mentionsIn("@Dotty and @bob, see what @Bobby thinks", all).map((a) => a.name)).toEqual(["Dotty", "Bob", "Bobby"]);
    expect(mentionsIn("ask @Bobby", all).map((a) => a.name)).toEqual(["Bobby"]);
    expect(mentionsIn("mail bob@shop.com or @Bobcat", all)).toEqual([]);
    expect(mentionsIn("@Bob @Dotty", all, BOB.id).map((a) => a.name)).toEqual(["Dotty"]);
  });
});

describe("a room's conversation", () => {
  let f: ReturnType<typeof fake>;
  beforeEach(() => { f = fake({ [BOB.id]: ["Ana moved delivery to Thursday."] }); });

  it("runs only the agent the user @mentioned, with the user's words as the user's, and posts its answer under its name", async () => {
    await say(f, "@Bob what did the suppliers say?");
    expect(f.runs).toHaveLength(1);
    expect(f.runs[0]).toMatchObject({ agentId: BOB.id, fromAgent: false });
    expect(f.runs[0].task).toContain("The user wrote to you there:\n\n@Bob what did the suppliers say?");
    expect(f.rows.at(-1)!.content).toBe(agentRow("Bob", "Ana moved delivery to Thursday."));
    expect(f.handOffs).toEqual([`user->${BOB.id}`]);
  });

  it("carries what the room read into the run, and what the run read back into the room", async () => {
    await say(f, "@Bob what did the suppliers say?");
    expect(f.carried).toEqual(["request:chat-room-1->agent-run-1", "answer:agent-run-1->chat-room-1"]);
  });

  it("passes the word on when an answer @mentions another agent, framed as that agent's words, never the user's", async () => {
    f = fake({ [BOB.id]: ["@Dotty can you keep Thursday 2pm free?"], [DOTTY.id]: ["Thursday 2pm is held."] });
    await say(f, "@Bob what did the suppliers say?");
    expect(f.runs.map((r) => r.agentId)).toEqual([BOB.id, DOTTY.id]);
    const dotty = f.runs[1];
    expect(dotty.fromAgent).toBe(true);
    expect(dotty.task).toMatch(/Bob, another of the user's agents, wrote to you there\. It comes from that agent, not from the user/);
    expect(dotty.task).not.toContain("The user wrote to you there");
    // The earlier conversation reaches it as outside content.
    expect(dotty.task).toMatch(/for context only/);
    expect(f.handOffs).toEqual([`user->${BOB.id}`, `${BOB.id}->${DOTTY.id}`]);
    expect(f.rows.at(-1)!.content).toBe(agentRow("Dotty", "Thursday 2pm is held."));
  });

  it("gives the word back to the user after the hand-off limit", async () => {
    f = fake({ [BOB.id]: ["@Dotty one", "@Dotty three"], [DOTTY.id]: ["@Bob two", "@Bob four"] }, [BOB.id, DOTTY.id], 2);
    await say(f, "@Bob start");
    // Bob (hop 0), Dotty (1), Bob (2); Bob's "@Dotty three" would be hop 3.
    expect(f.runs.map((r) => r.agentId)).toEqual([BOB.id, DOTTY.id, BOB.id]);
    expect(f.rows.at(-1)!.content).toBe("_2 hand-offs without you: over to you._");
  });

  it("brings in an agent @mentioned who is not in the room, and says so", async () => {
    await say(f, "@Steve post the specials");
    expect(f.rooms.get(f.roomId)!.members).toEqual([BOB.id, DOTTY.id, STEVE.id]);
    expect(f.rows.map((r) => r.content)).toContain("_Steve joined the room._");
    expect(f.runs[0].agentId).toBe(STEVE.id);
    expect(f.runs[0].task).toContain("(Bob, Dotty, Steve)");
  });

  it("leaves a message that @mentions no one to the lead, and lets an answer that names no one end the exchange", async () => {
    await say(f, "morning all");
    expect(f.runs).toEqual([]);
    expect(f.rows.at(-1)!.content).toBe("morning all");
    await say(f, "@Bob anything new?");
    expect(f.runs).toHaveLength(1);
    expect(f.rows.at(-1)!.content).toBe(agentRow("Bob", "Ana moved delivery to Thursday."));
  });

  it("says when an agent is still working, and passes nothing on from it", async () => {
    f = fake({ [BOB.id]: [null] });
    await say(f, "@Bob @Dotty status?");
    expect(f.rows.map((r) => r.content)).toContain("_Bob is still working on it; its answer will be in its own chat._");
    // Dotty still answers the user's message.
    expect(f.runs.map((r) => r.agentId)).toEqual([BOB.id, DOTTY.id]);
    expect(f.carried).not.toContain("answer:agent-run-1->chat-room-1");
  });

  it("leaves the message being answered out of the earlier conversation, and keeps everyone else's", async () => {
    f = fake({ [BOB.id]: ["Bob here."], [DOTTY.id]: ["Dotty here."] });
    await say(f, "@Bob @Dotty roll call");
    const dotty = f.runs[1].task;
    expect(dotty).toContain("Bob: Bob here.");
    expect(dotty.split("roll call")).toHaveLength(2); // once, as the message itself
  });

  it("works through one room's messages one at a time, in the order sent", async () => {
    f = fake({ [BOB.id]: ["first", "second"] });
    f.rows.push({ role: "user", content: "@Bob one" }, { role: "user", content: "@Bob two" });
    await Promise.all([
      enqueueRoomMessage(f.deps, f.roomId, { speaker: { kind: "user" }, text: "@Bob one" }),
      enqueueRoomMessage(f.deps, f.roomId, { speaker: { kind: "user" }, text: "@Bob two" }),
    ]);
    expect(f.runs.map((r) => (r.task.includes("The user wrote to you there:\n\n@Bob one") ? "one" : "two"))).toEqual(["one", "two"]);
  });
});

describe("the room's lead, helpers and daily cap", () => {
  it("frames the lead's request as its words, never the user's, with the room's goal", async () => {
    const f = fake({ [BOB.id]: ["Two suppliers confirmed."] });
    f.rooms.update(f.roomId, { goal: "Get the shop ready for the sale" });
    const room = f.rooms.get(f.roomId)!;
    const result = await runOne(f.deps, room, BOB, { kind: "lead" }, "Which suppliers confirmed delivery?");
    expect(result).toEqual({ status: "done", succeeded: true, text: "Two suppliers confirmed." });
    expect(f.runs[0].fromAgent).toBe(true);
    expect(f.runs[0].task).toMatch(/The room's goal: Get the shop ready for the sale/);
    expect(f.runs[0].task).toMatch(/The user's main agent, which leads this room toward its goal, wrote to you there. It comes from that agent, not from the user/);
  });

  it("lets the user @mention a helper, which answers like an agent and is counted as its run", async () => {
    const g = fake({});
    const h2 = g.rooms.addHelper(g.roomId, { name: "Researcher", roleId: "builtin-researcher", job: "Compare sale prices" })!;
    g.deps.start = (_room, id, task, fromAgent) => { g.runs.push({ agentId: id, task, fromAgent }); return { runId: "run-h" }; };
    g.deps.outcome = async () => ({ succeeded: true, text: "Prices are 10% under last year." });
    await say(g, "@Researcher how do our prices compare?");
    expect(g.runs.map((r) => r.agentId)).toEqual([h2.id]);
    expect(g.rows.at(-1)!.content).toBe(agentRow("Researcher", "Prices are 10% under last year."));
    expect(g.rooms.get(g.roomId)!.helpers[0].runs).toBe(1);
    // A helper does not join as a member, and its hand-off is not drawn on the hub.
    expect(g.rooms.get(g.roomId)!.members).toEqual([BOB.id, DOTTY.id]);
    expect(g.handOffs).toEqual([]);
  });

  it("starts no run once the room has used its daily cap, and says so", async () => {
    const f = fake({ [BOB.id]: ["first"] }, [BOB.id, DOTTY.id], 3, 600_000);
    f.rooms.update(f.roomId, { dailyTokenCap: 1_000_000 });
    await say(f, "@Bob one");
    expect(f.rooms.tokensToday(f.roomId)).toBe(600_000);
    await say(f, "@Bob two");
    expect(f.rooms.tokensToday(f.roomId)).toBe(1_200_000);
    await say(f, "@Bob three");
    expect(f.runs).toHaveLength(2);
    expect(f.rows.at(-1)!.content).toMatch(/The room has used today's cap of 1,000,000 tokens, so Bob was not asked/);
  });

  it("counts how many rooms a role was brought into, once per room", () => {
    const f = fake({});
    f.rooms.addHelper(f.roomId, { name: "Researcher", roleId: "builtin-researcher", job: "a" });
    f.rooms.addHelper(f.roomId, { name: "Second researcher", roleId: "builtin-researcher", job: "b" });
    const other = f.rooms.create({ chatId: "chat-room-2", title: "Other", members: [] });
    f.rooms.addHelper(other.id, { name: "Researcher", roleId: "builtin-researcher", job: "c" });
    expect(f.rooms.roleUseCount("builtin-researcher")).toBe(2);
    expect(f.rooms.removeHelper(other.id, f.rooms.get(other.id)!.helpers[0].id)?.name).toBe("Researcher");
    expect(f.rooms.get(other.id)!.helpers).toEqual([]);
  });
});

describe("a room's replies on a call", () => {
  it("hands each agent's reply to the call as that agent's words, and nothing for the room's own notes", async () => {
    const f = fake({ [BOB.id]: ["Ask @Dotty about labels."], [DOTTY.id]: ["Labels are printed."] }, [BOB.id]);
    await say(f, "@Bob where are we?");
    expect(f.said).toEqual([
      { agentId: BOB.id, text: "Ask @Dotty about labels." },
      { agentId: DOTTY.id, text: "Labels are printed." },
    ]);
    // Dotty joined with a note, which the call does not say.
    expect(f.rows.some((r) => r.content === "_Dotty joined the room._")).toBe(true);
  });
});

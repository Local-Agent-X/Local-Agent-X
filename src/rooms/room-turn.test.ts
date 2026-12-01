// A room's conversation (room-turn.ts): an agent answers only when @mentioned,
// as itself, framed by who wrote to it; what it read follows its answer; an
// agent @mentioned from outside joins; the word comes back to the user after
// the room's hand-off limit.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createRoomStore, type RoomStore } from "./room-store.js";
import { agentRow, enqueueRoomMessage, mentionsIn, runRoom, type RoomDeps } from "./room-turn.js";

const BOB = { id: "a-bob", name: "Bob" };
const DOTTY = { id: "a-dotty", name: "Dotty" };
const BOBBY = { id: "a-bobby", name: "Bobby" };
const STEVE = { id: "a-steve", name: "Steve" };

interface Fake {
  deps: RoomDeps;
  rooms: RoomStore;
  rows: Array<{ role: string; content: string }>;
  runs: Array<{ agentId: string; task: string; fromAgent: boolean }>;
  carried: string[];
  handOffs: string[];
}

/** A room with fake runs: each agent answers with what `replies` holds for it, in turn. */
function fake(replies: Record<string, Array<string | null>>, members = [BOB.id, DOTTY.id], hopLimit = 3): Fake & { roomId: string } {
  const rooms = createRoomStore(join(mkdtempSync(join(tmpdir(), "lax-rooms-")), "rooms.json"));
  const room = rooms.create({ chatId: "chat-room-1", title: "Shop week", members, hopLimit });
  const rows: Array<{ role: string; content: string }> = [];
  const runs: Fake["runs"] = [];
  const carried: string[] = [];
  const handOffs: string[] = [];
  const pending = new Map<string, string | null>();
  const deps: RoomDeps = {
    rooms,
    agents: () => [BOB, DOTTY, BOBBY, STEVE],
    start: (agentId, task, fromAgent) => {
      runs.push({ agentId, task, fromAgent });
      const runId = `run-${runs.length}`;
      const queued = replies[agentId] ?? [];
      pending.set(runId, queued.length > 0 ? queued.shift()! : "Done.");
      return { runId };
    },
    runSession: (runId) => `agent-${runId}`,
    outcome: async (runId) => { const text = pending.get(runId); return text === null || text === undefined ? null : { succeeded: true, text }; },
    carry: (from, to, direction) => { carried.push(`${direction}:${from}->${to}`); },
    history: () => rows.map((row) => ({ ...row })),
    post: async (_chatId, content) => { rows.push({ role: "assistant", content }); },
    handOff: (from, to) => { handOffs.push(`${from ?? "user"}->${to}`); },
  };
  return { deps, rooms, rows, runs, carried, handOffs, roomId: room.id };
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

  it("tells the user when no one was @mentioned, and lets an answer that names no one end the exchange", async () => {
    await say(f, "morning all");
    expect(f.runs).toEqual([]);
    expect(f.rows.at(-1)!.content).toMatch(/No one was @mentioned/);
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

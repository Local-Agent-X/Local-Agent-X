// What the watch feed calls a run: never what someone wrote to the agent, one
// line, masked, at most 80 characters.
import { beforeEach, describe, expect, it } from "vitest";
import { Handler } from "../agency/handler.js";
import { OP_TYPE } from "../ops/op-types.js";
import type { Op } from "../ops/types.js";
import { markSessionPrivate } from "../session/private-session.js";
import { titleFromFirstMessage } from "../session/chat-title.js";
import type { Session } from "../types.js";
import { CALLERS_RUN, chatsOf, runName, UNNAMED_AGENT, UNNAMED_CHAT, UNNAMED_WORK, WATCH_NAME_MAX, watchName } from "./watch-names.js";
import { putOp } from "./watch-op.test-helper.js";

const TASK = "Tell my landlord Dana I will be late with the rent again this month, sorry";
let sessions: Map<string, Session>;
let n = 0;
const ctx = () => ({ sessionStore: { list: () => [...sessions.values()].map((s) => ({ id: s.id, title: s.title })), load: (id: string) => sessions.get(id) ?? null } }) as never;

function chat(title: string, messages: unknown[] = [{ role: "user", content: TASK }]): string {
  const id = `chat-watch-${process.pid}-${n++}`;
  sessions.set(id, { id, title, messages, createdAt: 0, updatedAt: 0 } as unknown as Session);
  return id;
}
const nameOf = (op: Op, agentId?: string) => runName(chatsOf(ctx()), { opId: op.id, type: op.type, sessionId: op.canonical?.sessionId ?? undefined, agentId });
const turnIn = (sessionId: string, over: Partial<Op> = {}, type: string = OP_TYPE.chatTurn) => putOp(type, { task: TASK, ...over }, "running", sessionId);

beforeEach(() => { sessions = new Map(); });

describe("a chat turn's name", () => {
  it("is the chat's title, for a typed turn and a spoken one", () => {
    const id = chat("Rent plan");
    expect(nameOf(turnIn(id))).toBe("Rent plan");
    expect(nameOf(turnIn(id, {}, OP_TYPE.voiceTurn))).toBe("Rent plan");
  });

  it("is Chat while the title is still the first words the owner typed, saved or not yet, cut or whole", () => {
    const cut = titleFromFirstMessage(TASK);
    expect(cut).toMatch(/\.\.\.$/);
    expect(nameOf(turnIn(chat(cut)))).toBe(UNNAMED_CHAT);
    expect(nameOf(turnIn(chat(cut, [])))).toBe(UNNAMED_CHAT);
    expect(nameOf(turnIn(chat("Rent plan", [])))).toBe("Rent plan");
    expect(nameOf(turnIn(chat("call dana", [{ role: "user", content: "call dana" }])))).toBe(UNNAMED_CHAT);
    // With a picture, the message is saved in parts, a note before the words.
    expect(nameOf(turnIn(chat(cut, [{ role: "user", content: [{ type: "text", text: `[file: a.png]\n${TASK}` }, { type: "image_url", image_url: { url: "x" } }] }])))).toBe(UNNAMED_CHAT);
  });

  it("is Chat when it cannot be told apart from them: compacted away, a chat not on record, a private chat", () => {
    expect(nameOf(turnIn(chat("Rent plan", [{ role: "system", content: "[COMPACTED CONTEXT — 4 messages]" }, { role: "user", content: "and now?" }])))).toBe(UNNAMED_CHAT);
    expect(nameOf(turnIn("chat-nowhere"))).toBe(UNNAMED_CHAT);
    const id = chat("Rent plan");
    markSessionPrivate(id);
    expect(nameOf(turnIn(id))).toBe(UNNAMED_CHAT);
  });

  it("follows the title once a model names the chat", () => {
    const id = chat(titleFromFirstMessage(TASK));
    const op = turnIn(id);
    expect(nameOf(op)).toBe(UNNAMED_CHAT);
    sessions.get(id)!.title = "Rent plan";
    expect(nameOf(op)).toBe("Rent plan");
  });
});

describe("work another caller asked for", () => {
  const stamp = { startedBy: { who: "other" as const, by: "Agent X on Office PC", peerId: "p1" } };

  it("has one fixed name: its turn, an agent it started, work below it, and any turn in a caller's thread", () => {
    const turn = turnIn(chat("Quarterly numbers"), stamp);
    expect(nameOf(turn)).toBe(CALLERS_RUN);
    expect(nameOf(putOp(OP_TYPE.agentSpawn, { parentOpId: turn.id }), "x")).toBe(CALLERS_RUN);
    expect(nameOf(putOp(OP_TYPE.appBuild, stamp))).toBe(CALLERS_RUN);
    sessions.set("peer-abc-weekly", { id: "peer-abc-weekly", title: "Their words", messages: [], createdAt: 0, updatedAt: 0 } as unknown as Session);
    expect(nameOf(turnIn("peer-abc-weekly"))).toBe(CALLERS_RUN);
  });

  it("whose lineage cannot be read is not named by its title", () => {
    const op = turnIn(chat("Quarterly numbers"));
    const looped = putOp(OP_TYPE.chatTurn, { parentOpId: op.id }, "running", op.canonical!.sessionId!);
    Object.assign(op, { parentOpId: looped.id });
    putOp(OP_TYPE.chatTurn, op, "running", op.canonical!.sessionId!);
    expect(nameOf(looped)).toBe(UNNAMED_WORK);
  });
});

describe("background work", () => {
  it("has fixed words by its type and never its task, a type a model made up included", () => {
    expect(nameOf(putOp(OP_TYPE.mailWatch, { task: "From: bank@example.com" }))).toBe("Checking mail");
    expect(nameOf(putOp(OP_TYPE.travelWatch))).toBe("Watching travel");
    expect(nameOf(putOp("email the landlord"))).toBe(UNNAMED_WORK);
    const titled = new Set<string>([OP_TYPE.chatTurn, OP_TYPE.voiceTurn, OP_TYPE.agentSpawn]);
    for (const type of Object.values(OP_TYPE).filter((t) => !titled.has(t))) {
      const name = nameOf(putOp(type, { task: TASK }));
      expect(name, type).not.toBe(UNNAMED_WORK);
      expect(name, type).not.toContain("landlord");
      expect(name.length).toBeLessThanOrEqual(WATCH_NAME_MAX);
    }
  });
});

describe("a spawned agent's name", () => {
  const agent = (name: string, role: string) => {
    const { agentId } = Handler.getInstance().attachExternalRun({ name, role, task: TASK });
    return nameOf(putOp(OP_TYPE.agentSpawn, { task: TASK }), agentId);
  };

  it("is the name and role it was started with", () => {
    expect(agent("Chunk 3/13: Checkout", "builder")).toBe("Chunk 3/13: Checkout (Builder)");
    expect(agent("Researcher", "researcher")).toBe("Researcher");
  });

  it("is its role, or neutral, when it had no name of its own: never the start of its task", () => {
    expect(agent("", "researcher")).toBe("Researcher");
    expect(agent("", "")).toBe(UNNAMED_AGENT);
    expect(nameOf(putOp(OP_TYPE.agentSpawn, { task: TASK }), "field-agent-gone")).toBe(UNNAMED_AGENT);
  });
});

describe("watchName", () => {
  it("is one line, capped, with secrets masked before the cut", () => {
    expect(watchName("Rent\nplan\u2028for\u0000 May")).toBe("Rent plan for May");
    const long = watchName(`${"word ".repeat(40)}`)!;
    expect(long.length).toBeLessThanOrEqual(WATCH_NAME_MAX);
    expect(long).toMatch(/…$/);
    const key = `sk-ant-api03-${"aB3dE5fG7h".repeat(9)}`;
    for (const text of [`Use ${key}`, `${"x".repeat(60)} ${key}`]) expect(watchName(text)).not.toContain("aB3dE5fG7h");
    expect(watchName(" \n ")).toBeNull();
    expect(watchName("🏙".repeat(60))!.length).toBeLessThanOrEqual(WATCH_NAME_MAX);
  });
});

// A row the app writes into a chat outside its turns (a personal agent's
// request and report, a worker's completion) goes through the session cache
// and saveSession: the chat's next turn, which saves from the cached copy,
// keeps it; every open window is told to re-read the chat; and a row written
// while the chat is mid-turn waits for the turn to end instead of being lost
// under it.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionHelpers } from "./session-helpers.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import type { Session } from "../types.js";
import type { MemoryIndex, SessionStore } from "../memory/index.js";

const memoryIndex = { markDirty() {}, async indexChunksIdempotent() { return { added: 0 }; } } as unknown as MemoryIndex;
const CHAT = "chat-bob-rows";

let dataDir: string;
let disk: Map<string, Session>;
let announced = 0;
let helpers: ReturnType<typeof createSessionHelpers>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-append-row-"));
  disk = new Map([[CHAT, { id: CHAT, title: "Bob", messages: [{ role: "user", content: "hi" }], createdAt: 1, updatedAt: 1 }]]);
  const store = {
    load: (id: string) => (disk.has(id) ? structuredClone(disk.get(id)!) : null),
    save: (s: Session) => { disk.set(s.id, structuredClone(s)); },
  } as unknown as SessionStore;
  announced = 0;
  helpers = createSessionHelpers({ sessionStore: store, memoryIndex, dataDir, maxCached: 10, onListedChatSaved: () => { announced++; } });
});
afterEach(() => { releaseTurn(CHAT); rmSync(dataDir, { recursive: true, force: true }); });

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const contents = (id = CHAT) => disk.get(id)!.messages.map((m) => m.content);

describe("a row the app writes into a chat", () => {
  it("is saved, and every open window is told to re-read the chat", async () => {
    helpers.appendAssistantRow(CHAT, "**Your main agent asked Bob:** email Jenny");
    await settle();
    expect(contents()).toEqual(["hi", "**Your main agent asked Bob:** email Jenny"]);
    expect(announced).toBeGreaterThan(0);
  });

  it("survives the chat's next turn, which saves from the cached copy", async () => {
    const cached = helpers.getOrCreateSession(CHAT);
    helpers.appendAssistantRow(CHAT, "**Agent Bob completed:** drafted it");
    await settle();
    // The next turn picks up the same cached session and saves it.
    const turn = helpers.getOrCreateSession(CHAT);
    expect(turn).toBe(cached);
    turn.messages.push({ role: "user", content: "thanks" });
    await helpers.saveSession(turn);
    expect(contents()).toEqual(["hi", "**Agent Bob completed:** drafted it", "thanks"]);
  });

  it("written while the chat is mid-turn, waits for the turn to end, then lands after it", async () => {
    const turn = helpers.getOrCreateSession(CHAT);
    expect(acquireTurn(CHAT, new AbortController())).toBe(true);
    helpers.appendAssistantRow(CHAT, "**Agent Bob completed:** drafted it");
    await settle();
    expect(contents()).toEqual(["hi"]);
    // The turn finishes and saves its own copy.
    turn.messages.push({ role: "assistant", content: "turn reply" });
    await helpers.saveSession(turn);
    releaseTurn(CHAT);
    await settle();
    expect(contents()).toEqual(["hi", "turn reply", "**Agent Bob completed:** drafted it"]);
  });

  it("writes nothing for a chat that does not exist", async () => {
    helpers.appendAssistantRow("chat-nobody", "row");
    await settle();
    expect(disk.has("chat-nobody")).toBe(false);
    expect(announced).toBe(0);
  });
});

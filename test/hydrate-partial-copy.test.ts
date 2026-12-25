// 2026-12-25: a long chat opened after a restart at its last ten messages, with
// no way up to the rest, until a message was sent in it. The page's cache keeps
// ten messages a chat; the fetch that brings in the rest was thrown away
// because the cached copy's time was newer than the server's, the rule that
// protects a turn the page is running. A copy the page holds only part of
// (`_partial`) never stands in for the server's.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const src = (name: string) => readFileSync(join(jsDir, name), "utf8");

type Msg = { role: string; content: string; _tools?: unknown[] };
type Chat = { id: string; title?: string; updatedAt: number; messages: Msg[]; _partial?: boolean; _needsHydrate?: boolean; serverBacked?: boolean };
type ServerChat = { id: string; title: string; updatedAt: number; messages: Msg[] };
type Page = {
  chats: () => Chat[];
  hydrateChat: (chat: Chat, opts?: { entry?: boolean; force?: boolean }) => Promise<void>;
  syncChatsFromServer: () => Promise<void>;
  saveChats: () => void;
  stored: () => Array<Record<string, unknown>>;
  turnRunning: Set<string>;
};

const history = (n: number): Msg[] =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i}`, ...(i % 2 ? { _tools: [{ name: "bash" }] } : {}) }));

/** The page as it boots: app-state.js reads the cache, app-sync.js talks to `server`. */
function boot(cached: unknown[], server: ServerChat[]): Page {
  const store = new Map<string, string>([["lax_chats_v2", JSON.stringify(cached)]]);
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  const turnRunning = new Set<string>();
  const win: Record<string, unknown> = { isActive: (id: string) => turnRunning.has(id) };
  const fetch = async (url: string) => {
    if (url.endsWith("/api/sessions")) {
      return { ok: true, json: async () => server.map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt, messageCount: s.messages.length * 3 })) };
    }
    const found = server.find((s) => url.endsWith(`/api/sessions/${s.id}`));
    return found ? { ok: true, json: async () => structuredClone(found) } : { ok: false, json: async () => ({}) };
  };
  // eslint-disable-next-line no-new-func
  const page = new Function("localStorage", "window", "BroadcastChannel", "API", "AUTH_TOKEN", "fetch", "renderSidebar", "document",
    `${src("app-state.js")}\n${src("app-sync.js")}\nreturn { chats: () => chats, hydrateChat, syncChatsFromServer, saveChats };`,
  )(localStorage, win, undefined, "", "tok", fetch, () => {}, { getElementById: () => null });
  return { ...page, turnRunning, stored: () => JSON.parse(store.get("lax_chats_v2") || "[]") };
}

/** What saveChats left of a chat: its last ten messages, as text. */
const cacheRow = (id: string, updatedAt: number, all: Msg[]) =>
  ({ id, title: "Campaign", updatedAt, messageCount: all.length, serverBacked: true, messages: all.slice(-10).map((m) => ({ role: m.role, content: m.content })) });

describe("a chat the page holds only part of", () => {
  it("opens whole after a restart, when the cached copy's time is the newer one", async () => {
    const all = history(300);
    const page = boot([cacheRow("c1", 2000, all)], [{ id: "c1", title: "Campaign", updatedAt: 1000, messages: all }]);
    await page.syncChatsFromServer();
    const chat = page.chats()[0];
    expect(chat.messages).toHaveLength(10);
    expect(chat._needsHydrate).toBe(true);
    await page.hydrateChat(chat, { entry: true });
    expect(chat.messages).toHaveLength(300);
    expect(chat.messages[299]._tools).toEqual([{ name: "bash" }]);
    expect(chat._partial).toBeUndefined();
    expect(chat._needsHydrate).toBeUndefined();
  });

  it("is fetched even when short: the cache keeps no tool steps", async () => {
    const all = history(4);
    const page = boot([cacheRow("c1", 2000, all)], [{ id: "c1", title: "Campaign", updatedAt: 2000, messages: all }]);
    await page.syncChatsFromServer();
    const chat = page.chats()[0];
    expect(chat._needsHydrate).toBe(true);
    await page.hydrateChat(chat);
    expect(chat.messages[3]._tools).toEqual([{ name: "bash" }]);
  });

  it("takes the server's copy when that one is the shorter", async () => {
    const all = history(300);
    const page = boot([cacheRow("c1", 1000, all)], [{ id: "c1", title: "Campaign", updatedAt: 1000, messages: all.slice(0, 4) }]);
    await page.syncChatsFromServer();
    const chat = page.chats()[0];
    await page.hydrateChat(chat);
    expect(chat.messages).toHaveLength(4);
  });

  it("stays as it is while a turn runs on it here, and is fetched once the turn is over", async () => {
    const all = history(300);
    const page = boot([cacheRow("c1", 1000, all)], [{ id: "c1", title: "Campaign", updatedAt: 1000, messages: all }]);
    const chat = page.chats()[0];
    chat.messages.push({ role: "user", content: "sent before the fetch answered" });
    chat.updatedAt = 3000;
    page.turnRunning.add("c1");
    await page.hydrateChat(chat);
    expect(chat.messages).toHaveLength(11);
    expect(chat._needsHydrate).toBe(true);
    expect(chat._partial).toBe(true);
    page.turnRunning.clear();
    await page.hydrateChat(chat);
    expect(chat.messages).toHaveLength(300);
  });

  it("keeps the mark when the list replaces it with the server's row", async () => {
    const all = history(300);
    const page = boot([cacheRow("c1", 1000, all)], [
      { id: "c1", title: "Campaign", updatedAt: 5000, messages: all },
      { id: "c2", title: "From the phone", updatedAt: 4000, messages: history(2) },
    ]);
    await page.syncChatsFromServer();
    expect(page.chats().map((c) => [c.id, c._partial, c._needsHydrate])).toEqual([["c1", true, true], ["c2", true, true]]);
  });

  it("is a fact about this page, never written to the cache", async () => {
    const page = boot([cacheRow("c1", 1000, history(30))], []);
    expect(page.chats()[0]._partial).toBe(true);
    page.saveChats();
    expect(page.stored()[0]).not.toHaveProperty("_partial");
  });
});

describe("a chat the page holds all of", () => {
  it("keeps its own messages over an older fetch, as a running turn needs", async () => {
    const all = history(6);
    const page = boot([], [{ id: "c1", title: "Chat", updatedAt: 1000, messages: all.slice(0, 4) }]);
    const chat: Chat = { id: "c1", updatedAt: 2000, messages: all };
    page.chats().push(chat);
    await page.hydrateChat(chat);
    expect(chat.messages).toHaveLength(6);
  });
});

describe("a chat the server made, added to the page with no messages", () => {
  it("shows the server's messages, though it was added later than they were saved", async () => {
    const page = boot([], [{ id: "room-1", title: "# Room", updatedAt: 1000, messages: history(8) }]);
    const chat: Chat = { id: "room-1", title: "# Room", messages: [], updatedAt: 9000, _needsHydrate: true, _partial: true };
    page.chats().push(chat);
    await page.hydrateChat(chat, { entry: true });
    expect(chat.messages).toHaveLength(8);
  });

  it("is marked wherever a page script makes one", () => {
    // The list's own stub (app-sync.js) takes the mark from the copy it replaces.
    const unmarked = readdirSync(jsDir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".js") && f !== "app-sync.js")
      .flatMap((f) => src(f).split("\n").filter((line) => line.includes("_needsHydrate: true") && !line.includes("_partial: true")).map((line) => `${f}: ${line.trim()}`));
    expect(unmarked).toEqual([]);
  });
});

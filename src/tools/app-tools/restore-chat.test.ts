// sidebar_restore_chat finds the deleted chat the user means and puts it back on
// the lists. That the window it was deleted in shows it again is
// test/sidebar-deleted-chat-returns.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { broadcastAll } = vi.hoisted(() => ({ broadcastAll: vi.fn() }));
vi.mock("../../chat-ws/index.js", async (orig) => ({ ...(await orig<object>()), broadcastAll }));

import { SessionStore } from "../../memory/session-store.js";
import { bindChatRemoval, isListedChat, removeChatFromLists, type ChatRemovalDeps } from "../../session/remove.js";
import type { Session } from "../../types.js";
import { UnifiedToolRegistry } from "../registry.js";
import { collectRuntimeTools } from "../runtime-tool-names.js";
import { sidebarRestoreChat } from "./restore-chat.js";

let dataDir = "";
let store: SessionStore;
let deps: ChatRemovalDeps;

beforeEach(() => {
  broadcastAll.mockClear();
  dataDir = mkdtempSync(join(tmpdir(), "lax-restore-chat-"));
  store = new SessionStore(dataDir);
  const cache = new Map<string, Session>();
  deps = {
    dataDir, sessionStore: store,
    memoryIndex: { forgetChunksAtPath: () => 0, maintenanceDb: () => ({}) as never },
    getOrCreateSession: (id) => { const s = cache.get(id) ?? store.load(id)!; cache.set(id, s); return s; },
    saveSession: async (s) => { store.save(s); },
    flushSession: async () => {},
    dropSession: (id) => { cache.delete(id); },
  };
  bindChatRemoval(deps);
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const save = (id: string, title: string) =>
  store.save({ id, title, messages: [{ role: "user", content: "hi" }], createdAt: 1, updatedAt: 1 });
const listed = () => store.list().filter(isListedChat).map((m) => m.id).sort();

/** Two chats deleted moments apart, and one still listed. */
async function twoDeleted() {
  save("chat-trip", "Family trip deals");
  save("chat-short", "Trip video");
  save("chat-kept", "Groceries");
  await removeChatFromLists(deps, "chat-short", 1_000);
  await removeChatFromLists(deps, "chat-trip", 10_000);
}

describe("sidebar_restore_chat", () => {
  it("with no chat named, lists the deleted ones, last deleted first, and changes nothing", async () => {
    await twoDeleted();
    const r = await sidebarRestoreChat.execute({});
    expect(r.content.indexOf("chat-trip")).toBeGreaterThan(-1);
    expect(r.content.indexOf("chat-short")).toBeGreaterThan(r.content.indexOf("chat-trip"));
    expect(r.content).not.toContain("chat-kept");
    expect(listed()).toEqual(["chat-kept"]);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it.each(["chat-trip", "family TRIP deals", "deals"])("restores the one %s names, for good, and tells the windows", async (chat) => {
    await twoDeleted();
    const r = await sidebarRestoreChat.execute({ chat });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("Family trip deals");
    expect(listed()).toEqual(["chat-kept", "chat-trip"]);
    expect(broadcastAll).toHaveBeenCalledWith(expect.objectContaining({ type: "chat_list_changed" }));
    // Read back from disk, as after a restart and on a machine that syncs.
    const stored = new SessionStore(dataDir).load("chat-trip")!;
    expect(stored.removedAt).toBeUndefined();
    expect(stored.restoredAt).toBeGreaterThan(10_000);
    expect(stored.messages).toHaveLength(1);
    const row = store.list().find((m) => m.id === "chat-trip");
    expect(row).toMatchObject({ restoredAt: stored.restoredAt });
  });

  it("restores nothing when the words fit two deleted chats, and names both", async () => {
    await twoDeleted();
    const r = await sidebarRestoreChat.execute({ chat: "trip" });
    expect(r.content).toContain("Nothing was restored");
    expect(r.content).toContain("chat-trip");
    expect(r.content).toContain("chat-short");
    expect(listed()).toEqual(["chat-kept"]);
  });

  it("says so when no chat matches", async () => {
    await twoDeleted();
    const r = await sidebarRestoreChat.execute({ chat: "tax return" });
    expect(r.isError).toBe(true);
    expect(listed()).toEqual(["chat-kept"]);
  });
});

describe("finding it", () => {
  it("is not in any chat's loaded set, and tool_search finds it by how an agent asked", async () => {
    const catalog = await collectRuntimeTools();
    const tool = catalog.get("sidebar_restore_chat");
    expect(tool).toBeDefined();
    expect(tool!.audiences ?? []).toEqual([]);
    const registry = new UnifiedToolRegistry();
    for (const t of catalog.values()) registry.register(t);
    for (const query of [
      "restore deleted conversation chat sidebar undo most recent deletion",
      "undelete chat",
      "bring back deleted chat",
    ]) {
      expect(registry.search(query, 5).map((t) => t.name), query).toContain("sidebar_restore_chat");
    }
  }, 120_000);
});

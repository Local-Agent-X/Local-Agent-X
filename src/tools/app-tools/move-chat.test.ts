// sidebar_move_chat puts the chat the user means under the project or repo
// folder they mean, adding the folder to the sidebar when it is not there. That
// an open window follows is test/sidebar-move-chat.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { broadcastAll, ownCopyOf } = vi.hoisted(() => ({ broadcastAll: vi.fn(), ownCopyOf: vi.fn() }));
vi.mock("../../chat-ws/index.js", async (orig) => ({ ...(await orig<object>()), broadcastAll }));
vi.mock("../../agency/chat-own-copy.js", async (orig) => ({ ...(await orig<object>()), ownCopyOf }));

import { ProjectStore } from "../../agent-store/index.js";
import { SessionStore } from "../../memory/session-store.js";
import { _resetSessionProjectsForTest, getSessionProject } from "../../session/project.js";
import { bindChatRemoval } from "../../session/remove.js";
import type { Session } from "../../types.js";
import { UnifiedToolRegistry } from "../registry.js";
import { collectRuntimeTools } from "../runtime-tool-names.js";
import { sidebarMoveChat } from "./move-chat.js";

let dataDir = "";
let savedDataDir: string | undefined;
let store: SessionStore;
let projects: ProjectStore;
let repo = "";

beforeEach(() => {
  broadcastAll.mockClear();
  ownCopyOf.mockReset();
  savedDataDir = process.env.LAX_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "lax-move-chat-"));
  process.env.LAX_DATA_DIR = dataDir;
  repo = join(dataDir, "phone-app");
  mkdirSync(repo);
  store = new SessionStore(dataDir);
  projects = new (ProjectStore as unknown as new () => ProjectStore)();
  vi.spyOn(ProjectStore, "getInstance").mockReturnValue(projects);
  const cache = new Map<string, Session>();
  bindChatRemoval({
    dataDir, sessionStore: store,
    memoryIndex: { forgetChunksAtPath: () => 0, maintenanceDb: () => ({}) as never },
    getOrCreateSession: (id) => { const s = cache.get(id) ?? store.load(id)!; cache.set(id, s); return s; },
    saveSession: async (s) => { store.save(s); },
    flushSession: async () => {},
    dropSession: (id) => { cache.delete(id); },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  _resetSessionProjectsForTest();
  if (savedDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = savedDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const save = (id: string, title: string, more: Partial<Session> = {}) =>
  store.save({ id, title, messages: [{ role: "user", content: "hi" }], createdAt: 1, updatedAt: 1, ...more });
const code = (id: string, title: string, more: Partial<Session> = {}) => save(id, title, { mode: "code", ...more });
const project = (name: string) => projects.create({ name, description: "", workspace: "", agentIds: [] } as never);
const folder = (name: string) => projects.create({ name, description: "", workspace: join(dataDir, name), codeFolder: true, agentIds: [] } as never);
const move = (args: Record<string, unknown>, from?: string) => sidebarMoveChat.execute({ ...args, ...(from ? { _sessionId: from } : {}) });
/** As after a restart. */
const filedUnder = (id: string) => new SessionStore(dataDir).load(id)!.projectId;

describe("sidebar_move_chat", () => {
  it("puts the code session it is asked in under a repo not in the sidebar yet, adding it once", async () => {
    code("chat-a", "Phone app");
    code("chat-b", "Phone app tests");
    const r = await move({ to: repo }, "chat-a");
    expect(r.isError, r.content).toBeFalsy();
    await move({ to: repo }, "chat-b");
    const added = projects.list();
    expect(added).toMatchObject([{ name: "phone-app", workspace: repo, codeFolder: true }]);
    expect(filedUnder("chat-a")).toBe(added[0].id);
    expect(filedUnder("chat-b")).toBe(added[0].id);
    expect(getSessionProject("chat-a")).toBe(added[0].id);
    expect(store.list().find((m) => m.id === "chat-a")!.filedAt).toBeGreaterThan(0);
    expect(broadcastAll).toHaveBeenCalledWith(expect.objectContaining({ type: "chat_list_changed" }));
  });

  it("puts another chat, named by its title, under a chat project, and takes it out again", async () => {
    save("chat-a", "Here");
    save("chat-beds", "Raised beds");
    const garden = project("Garden");
    expect((await move({ chat: "raised", to: "garden" }, "chat-a")).isError).toBeFalsy();
    expect(filedUnder("chat-beds")).toBe(garden.id);
    expect(filedUnder("chat-a")).toBeUndefined();
    expect((await move({ chat: "chat-beds", to: "none" }, "chat-a")).isError).toBeFalsy();
    expect(filedUnder("chat-beds")).toBeUndefined();
  });

  it("moves an ordinary chat under no folder, and adds none", async () => {
    save("chat-a", "Here");
    const r = await move({ to: repo }, "chat-a");
    expect(r.isError).toBe(true);
    expect(r.content).toContain("code_handoff");
    expect(projects.list()).toEqual([]);
  });

  it("offers a code session only code folders by name, and an ordinary chat only chat projects", async () => {
    code("chat-c", "Code");
    save("chat-a", "Here");
    project("Shop");
    folder("till");
    const asCode = await move({ to: "Shop" }, "chat-c");
    expect(asCode.isError).toBe(true);
    expect(asCode.content).toContain('"till"');
    const asChat = await move({ to: "till" }, "chat-a");
    expect(asChat.isError).toBe(true);
    expect(asChat.content).toContain('"Shop"');
    expect([filedUnder("chat-c"), filedUnder("chat-a")]).toEqual([undefined, undefined]);
  });

  it.each([
    ["two projects", { to: "shop" }, ["Shop one", "Shop two"]],
    ["two chats", { to: "Shop one", chat: "beds" }, ["chat-1", "chat-2"]],
  ])("changes nothing when the words fit %s, and names both", async (_label, args, both) => {
    save("chat-1", "Beds north");
    save("chat-2", "Beds south");
    project("Shop one");
    project("Shop two");
    const r = await move(args, "chat-1");
    expect(r.isError).toBe(true);
    for (const name of both) expect(r.content).toContain(name);
    expect([filedUnder("chat-1"), filedUnder("chat-2")]).toEqual([undefined, undefined]);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it.each([
    ["a folder that is not there", () => join(dataDir, "gone")],
    ["nothing", () => " "],
  ])("refuses %s", async (_label, to) => {
    code("chat-a", "Here");
    expect((await move({ to: to() }, "chat-a")).isError).toBe(true);
    expect(projects.list()).toEqual([]);
  });

  it("leaves a session that works in its own copy of its project where it is, and adds no folder", async () => {
    code("chat-a", "Here");
    ownCopyOf.mockReturnValue({});
    const r = await move({ to: repo }, "chat-a");
    expect(r.isError).toBe(true);
    expect(r.content).toContain("own copy");
    expect(projects.list()).toEqual([]);
  });

  it("leaves an app's own session under Apps", async () => {
    code("ide-todo", "Todo");
    expect((await move({ to: repo, chat: "ide-todo" })).content).toContain("stays under Apps");
    expect(projects.list()).toEqual([]);
  });
});

describe("asking first", () => {
  const asks = (to: string, ...typed: string[]) => sidebarMoveChat.confirmWithUser!({ to }, { typed, userText: typed.join("\n") });

  it("asks about a folder that is not on the sidebar, naming it and what the session gains", () => {
    const why = asks(repo, "move this chat under the phone app's repo");
    expect(why).toContain(repo);
    expect(why).toContain(".env");
  });

  it("asks nothing about a folder on the sidebar, a name, a folder that is not there, or taking it out", () => {
    folder("phone-app");
    for (const to of [repo, "phone-app", join(dataDir, "gone"), "none"]) expect(asks(to), to).toBeNull();
  });

  it("asks nothing when the user wrote the path, in either kind of slash", () => {
    expect(asks(repo, `put this in ${repo}, please`)).toBeNull();
    expect(asks(repo, `put this in ${repo.replace(/\\/g, "/")}/`)).toBeNull();
  });

  it("still asks when they wrote a folder inside it, or one whose name only starts like it", () => {
    expect(asks(repo, `put this in ${join(repo, "src")}`)).not.toBeNull();
    expect(asks(repo, `put this in ${repo}-old`)).not.toBeNull();
  });
});

describe("finding it", () => {
  it("tool_search finds it by how the user asked", async () => {
    const catalog = await collectRuntimeTools();
    expect(catalog.get("sidebar_move_chat")!.audiences ?? []).toEqual([]);
    const registry = new UnifiedToolRegistry();
    for (const t of catalog.values()) registry.register(t);
    for (const query of [
      "move this chat into a folder",
      "move chat under project folder sidebar",
      "move session to repo folder",
      "move conversation under project",
    ]) {
      expect(registry.search(query, 5).map((t) => t.name), query).toContain("sidebar_move_chat");
    }
  }, 120_000);
});

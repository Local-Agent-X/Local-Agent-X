// Creating a project whose name was taken did nothing and said nothing: fetch
// resolves on a refusal, and the sidebar never looked at the answer. Here the
// real sidebar and sync scripts run in a page whose fetch is answered by the
// real project and session routes, and each change the server can refuse is
// told to the user and not drawn.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll: vi.fn() }));

import { ProjectStore } from "../src/agent-store/index.js";
import { handleProjectRoutes } from "../src/routes/agents/projects.js";
import { handleSessionRoutes } from "../src/routes/sessions.js";
import type { ServerContext } from "../src/server-context.js";
import { _resetSessionProjectsForTest } from "../src/session/project.js";
import type { Session } from "../src/types.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

const scripts = [
  "shared-escape.js", "shared-api.js", "drag-order.js", "sidebar-order.js", "sidebar-mode.js", "sidebar-pins.js", "sidebar-menus.js",
  "app-sync.js", "app-sidebar-actions.js", "app-sidebar-render.js",
].map((name) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8"));

// The state app-state.js holds, and the neighbours these scripts call.
const PAGE = `
  var API = '', AUTH_TOKEN = 't';
  var chats = [], projects = [], codeFolders = [], activeChat = null, pinnedChatIds = [];
  var expandedProjects = new Set(), projectLastAccessed = {}, deletedIds = {};
  function touchProject() {}
  function getDeletedIds() { return deletedIds; }
  function markDeleted(id) { deletedIds[id] = Date.now(); }
  function saveChats() {}
  function saveProjects() {}
  function chatTitleSettled(c) { return c.title || ''; }
  function chatTitleHtml(c) { return esc(c.title || ''); }
  function navigate() {}
  function handleChatListChanged() { return syncChatsFromServer(); }
`;

type Sent = { method: string; path: string; body?: unknown };
type Reply = { ok: boolean; status: number; json(): Promise<unknown> };

const refusal = (status: number, body: unknown): Reply => ({ ok: false, status, json: async () => body });
/** An answer that is not JSON, as a proxy's error page. */
const notJson = (status: number): Reply => ({ ok: false, status, json: async () => { throw new SyntaxError("Unexpected token <"); } });
const MARKUP = `No <img src=x onerror="window.ran=1"> here`;

const projectStore = ProjectStore.getInstance();

/** A page showing one chat, "Beds", which the server has too unless it is a draft. */
function setup(opts: { draft?: boolean; projectId?: string } = {}) {
  const stored = new Map<string, Session>();
  const filed = opts.projectId ? { projectId: opts.projectId } : {};
  if (!opts.draft) stored.set("c1", { id: "c1", title: "Beds", createdAt: 1, updatedAt: 5, messages: [], ...filed });
  const ctx = {
    projectStore,
    agentSync: { notifyChange: () => {} },
    sessionStore: {
      list: () => [...stored.values()].map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt, messageCount: s.messages.length, projectId: s.projectId, removedAt: s.removedAt })),
      load: (id: string) => stored.get(id) ?? null,
    },
    getOrCreateSession: (id: string) => stored.get(id),
    saveSession: async (s: Session) => { stored.set(s.id, s); },
    flushSession: async () => {},
    broadcastAll: () => 0,
  } as unknown as ServerContext;

  const sent: Sent[] = [];
  /** What the server answers a change with, in place of its routes. */
  const control: { change?: () => Promise<Reply> } = {};
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const document = window.document;
  document.body.innerHTML = '<div id="sidebar"><div id="project-list"></div><div id="chat-list"></div></div>';
  const page = window as unknown as Record<string, unknown>;
  const alert = vi.fn();
  const askText = vi.fn(async (): Promise<string | null> => null);
  Object.assign(page, { alert, askText, confirm: () => true });
  page.fetch = async (path: string, init: { method?: string; body?: string } = {}): Promise<Reply> => {
    const req: Sent = { method: init.method ?? "GET", path, ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    sent.push(req);
    if (req.method !== "GET" && control.change) return control.change();
    const res = mockResponse();
    const args = [req.method, new URL(path, "http://127.0.0.1"), mockJsonRequest(req.body ?? {}), res.res, ctx, "operator"] as const;
    if (!await handleProjectRoutes(...args) && !await handleSessionRoutes(...args)) throw new Error(`no route for ${req.method} ${path}`);
    const { status, body } = res;
    return { ok: status === 200, status: status!, json: async () => JSON.parse(body) };
  };
  window.eval(PAGE);
  // One eval, as the page's scripts share one scope for their top-level `const`s.
  window.eval(scripts.join("\n;\n"));
  page.seed = [{ id: "c1", title: "Beds", createdAt: 1, updatedAt: 5, messages: [], ...filed, ...(opts.draft ? {} : { serverBacked: true }) }];
  window.eval("chats = seed; renderSidebar();");

  const run = (js: string) => window.eval(js) as unknown as Promise<unknown>;
  const event = "{ stopPropagation() {}, preventDefault() {} }";
  const texts = (selector: string) => [...document.querySelectorAll(selector)].map((el) => el.textContent.trim());
  return {
    sent, control, alert, askText,
    changes: () => sent.filter((r) => r.method !== "GET"),
    stored: () => stored.get("c1"),
    sync: async () => { await run("syncProjectsFromServer()"); await run("syncChatsFromServer()"); },
    create: (name: string) => { askText.mockResolvedValueOnce(name); return run("newProject()"); },
    deleteProject: (id: string) => run(`deleteProject(${JSON.stringify(id)}, ${event})`),
    rename: (title: string) => { askText.mockResolvedValueOnce(title); return run(`renameChat('c1', ${event})`); },
    remove: (id = "c1") => run(`removeChat(${JSON.stringify(id)}, ${event})`),
    /** Edit on an app, and what its code session's row can then ask for. */
    openApp: (app: string) => run(`openAppCodeSession(${JSON.stringify(app)})`),
    renameTo: (id: string, title: string) => { askText.mockResolvedValueOnce(title); return run(`renameChat(${JSON.stringify(id)}, ${event})`); },
    moveTo: (id: string, projectId: string) => run(`moveChat(${JSON.stringify(id)}, ${JSON.stringify(projectId)}, ${event})`),
    chat: (id: string) => run(`chats.find(c => c.id === ${JSON.stringify(id)})`) as unknown as { title: string; projectId?: string; serverBacked?: boolean } | undefined,
    tombstoned: (id: string) => run(`!!getDeletedIds()[${JSON.stringify(id)}]`) as unknown as boolean,
    /** The server saves a message sent in the chat, whatever its id. */
    say: (id: string) => { stored.set(id, { id, title: "Blue header", createdAt: 1, updatedAt: Date.now(), messages: [{ role: "user", content: "Blue header" }] }); },
    deleteAll: () => run(`deleteAllChats(${event})`),
    projectNames: () => texts("#project-list .project-name"),
    chatTitles: () => texts("#sidebar .chat-item .chat-title"),
    chatProject: () => run("chats.find(c => c.id === 'c1').projectId") as unknown,
    /** The one message the user was shown, which put no element on the page. */
    told: () => {
      expect(alert).toHaveBeenCalledTimes(1);
      expect(document.querySelector("img")).toBeNull();
      return alert.mock.calls[0][0] as string;
    },
  };
}
type Page = ReturnType<typeof setup>;

beforeEach(() => { for (const p of projectStore.list()) projectStore.delete(p.id); });
afterEach(() => _resetSessionProjectsForTest());

describe("New project", () => {
  it("creates it and shows it, and says nothing", async () => {
    const s = setup();
    await s.create("Work");
    expect(s.sent).toEqual([
      { method: "POST", path: "/api/projects/from-starter", body: { name: "Work", description: "", agentIds: [] } },
      { method: "GET", path: "/api/projects" },
    ]);
    expect(s.projectNames()).toEqual(["Work"]);
    expect(s.alert).not.toHaveBeenCalled();
  });

  it("says the name is taken, keeps the one there is, and another name can be tried", async () => {
    const s = setup();
    await s.create("Work");
    await s.create("Work");
    expect(s.told()).toBe("Couldn't create the project: Project name 'Work' already exists");
    await s.sync();
    expect(s.projectNames()).toEqual(["Work"]);
    await s.create("Work 2");
    expect(s.projectNames().sort()).toEqual(["Work", "Work 2"]);
    expect(s.alert).toHaveBeenCalledTimes(1);
  });

  it("asks nothing of the server when the prompt is cancelled", async () => {
    const s = setup();
    await s.create("");
    expect(s.sent).toEqual([]);
    expect(s.alert).not.toHaveBeenCalled();
  });
});

describe("a change the server does not make is told to the user and not drawn", () => {
  const actions: Array<[label: string, prefix: string, act: (s: Page, projectId: string) => Promise<unknown>]> = [
    ["New project", "Couldn't create the project: ", (s) => s.create("Work")],
    ["Delete project", "Couldn't delete the project: ", (s, id) => s.deleteProject(id)],
    ["Rename chat", "Couldn't rename the chat: ", (s) => s.rename("Roses")],
    ["Delete chat", "Couldn't delete the chat: ", (s) => s.remove()],
    ["Delete all chats", "Couldn't delete the chats: ", (s) => s.deleteAll()],
  ];
  const answers: Array<[label: string, answer: () => Promise<Reply>, reason: string]> = [
    ["refused with a reason", async () => refusal(403, { error: "Not allowed here" }), "Not allowed here"],
    ["refused with markup in the reason", async () => refusal(400, { error: MARKUP }), MARKUP],
    ["refused without a reason", async () => refusal(404, { ok: true }), "HTTP 404"],
    ["refused with a body that is not JSON", async () => notJson(502), "HTTP 502"],
    ["never answered", async () => { throw new TypeError("Failed to fetch"); }, "Failed to fetch"],
  ];
  // A chat deleted while the server is out of reach is hidden on this page all
  // the same (sidebar-deleted-chat-returns.test.ts).
  const cases = actions.flatMap(([label, prefix, act]) => answers
    .filter(([how]) => !(label === "Delete chat" && how === "never answered"))
    .map(([how, answer, reason]) => ({ label, how, act, answer, message: prefix + reason })));

  it.each(cases)("$label, $how", async ({ act, answer, message }) => {
    const garden = projectStore.create({ name: "Garden", description: "", agentIds: [] });
    const s = setup({ projectId: garden.id });
    await s.sync();
    s.control.change = answer;
    await act(s, garden.id);
    expect(s.told()).toBe(message);
    const unchanged = async () => {
      expect(s.projectNames()).toEqual(["Garden"]);
      expect(s.chatTitles()).toEqual(["Beds"]);
      expect(await s.chatProject()).toBe(garden.id);
    };
    await unchanged();
    await s.sync();
    await unchanged();
  });
});

// Edit on an app opens the session `ide-<app>`, and an app's name can make that
// an id the server's session routes call invalid (over 64 characters, a dot, a space).
describe.each([["a 64-letter app", "a".repeat(64)], ["my.app", "my.app"], ["My App", "My App"]])("the code session of %s, whose id the server calls invalid", (_label, app) => {
  const id = `ide-${app}`;

  it("is deleted: the row goes and stays gone, and nothing is said", async () => {
    const s = setup();
    await s.openApp(app);
    expect(s.chatTitles()).toEqual([app]);
    await s.remove(id);
    expect(s.changes()).toEqual([{ method: "DELETE", path: `/api/sessions/${encodeURIComponent(id)}` }]);
    expect(s.chatTitles()).toEqual([]);
    expect(s.tombstoned(id)).toBe(true);
    await s.sync();
    expect(s.chatTitles()).toEqual([]);
    expect(s.alert).not.toHaveBeenCalled();
  });

  it("is renamed, and a sync keeps the new name", async () => {
    const s = setup();
    await s.openApp(app);
    await s.renameTo(id, "Roses");
    await s.sync();
    expect(s.chat(id)?.title).toBe("Roses");
    expect(s.alert).not.toHaveBeenCalled();
  });

  it("is moved into a project", async () => {
    const garden = projectStore.create({ name: "Garden", description: "", agentIds: [] });
    const s = setup();
    await s.openApp(app);
    await s.moveTo(id, garden.id);
    expect(s.chat(id)?.projectId).toBe(garden.id);
    expect(s.alert).not.toHaveBeenCalled();
  });

  it("once the server has saved it, a delete says it is hidden here only, and a rename is refused", async () => {
    const s = setup();
    await s.openApp(app);
    s.say(id);
    await s.sync();
    expect(s.chat(id)?.serverBacked).toBe(true);
    await s.renameTo(id, "Roses");
    expect(s.told()).toBe("Couldn't rename the chat: Invalid session ID");
    expect(s.chat(id)?.title).toBe("Blue header");
    s.alert.mockClear();
    await s.remove(id);
    expect(s.told()).toBe("Couldn't delete the chat: Invalid session ID. It is hidden from this sidebar only.");
    await s.sync();
    expect(s.chatTitles()).toEqual([]);
    expect(s.tombstoned(id)).toBe(true);
  });
});

describe("a change the server makes is shown, and nothing is said", () => {
  it("Delete project keeps its chats, out of it", async () => {
    const garden = projectStore.create({ name: "Garden", description: "", agentIds: [] });
    const s = setup({ projectId: garden.id });
    await s.sync();
    await s.deleteProject(garden.id);
    expect(s.projectNames()).toEqual([]);
    expect(s.chatTitles()).toEqual(["Beds"]);
    expect(s.alert).not.toHaveBeenCalled();
  });

  it("Rename chat, and a sync keeps the new name", async () => {
    const s = setup();
    await s.rename("Roses");
    expect(s.chatTitles()).toEqual(["Roses"]);
    expect(s.changes()).toEqual([{ method: "PATCH", path: "/api/sessions/c1", body: { title: "Roses" } }]);
    await vi.waitFor(() => expect(s.stored()?.title).toBe("Roses"));
    await s.sync();
    expect(s.chatTitles()).toEqual(["Roses"]);
    expect(s.alert).not.toHaveBeenCalled();
  });

  it("Rename chat on a new chat the server has no record of yet", async () => {
    const s = setup({ draft: true });
    await s.rename("Roses");
    expect(s.chatTitles()).toEqual(["Roses"]);
    expect(s.alert).not.toHaveBeenCalled();
  });

  it("Delete chat", async () => {
    const s = setup();
    await s.remove();
    expect(s.chatTitles()).toEqual([]);
    await vi.waitFor(() => expect(s.stored()?.removedAt).toBeGreaterThan(0));
    await s.sync();
    expect(s.chatTitles()).toEqual([]);
    expect(s.alert).not.toHaveBeenCalled();
  });

  it("Delete chat on a new chat the server has no record of yet", async () => {
    const s = setup({ draft: true });
    await s.remove();
    expect(s.chatTitles()).toEqual([]);
    expect(s.alert).not.toHaveBeenCalled();
  });

  it("Delete all chats", async () => {
    const s = setup();
    await s.deleteAll();
    expect(s.chatTitles()).toEqual([]);
    expect(s.alert).not.toHaveBeenCalled();
  });
});

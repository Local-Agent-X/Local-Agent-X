// "Remove from project" only changed this page's copy of the chat, so the next
// 30 s sync read the project back from the server and refiled it. Here the real
// sidebar and sync scripts run in a page whose fetch is answered by the real
// session routes over an in-memory store.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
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
  var expandedProjects = new Set(['p1', 'p2']), projectLastAccessed = {};
  function touchProject() {}
  function getDeletedIds() { return {}; }
  function saveChats() {}
  function chatTitleSettled(c) { return c.title || ''; }
  function chatTitleHtml(c) { return esc(c.title || ''); }
`;

const PROJECTS = [{ id: "p1", name: "Garden" }, { id: "p2", name: "Shop" }];
type PageChat = { id: string; projectId?: string; updatedAt: number; _needsHydrate?: boolean };
type Sent = { method: string; path: string; body?: unknown };
type Reply = { ok: boolean; status: number; json(): Promise<unknown> };

function setup(opts: { server?: string; local?: string; draft?: boolean; localUpdatedAt?: number }) {
  const stored = new Map<string, Session>();
  if (!opts.draft) {
    stored.set("c1", {
      id: "c1", title: "Beds", createdAt: 1, updatedAt: 5, messages: [],
      ...(opts.server ? { projectId: opts.server } : {}),
    });
  }
  const ctx = {
    sessionStore: {
      list: () => [...stored.values()].map((s) => ({ filedAt: s.filedAt, id: s.id, title: s.title, updatedAt: s.updatedAt, messageCount: s.messages.length, projectId: s.projectId })),
      load: (id: string) => stored.get(id) ?? null,
      projectForUI: (s: Session) => structuredClone(s),
    },
    projectStore: { get: (id: string) => PROJECTS.find((p) => p.id === id) ?? null },
    getOrCreateSession: (id: string) => stored.get(id),
    saveSession: async (s: Session) => { stored.set(s.id, s); },
    flushSession: async () => {},
  } as unknown as ServerContext;

  const sent: Sent[] = [];
  const control: { answer: (send: () => Promise<Reply>, req: Sent) => Promise<Reply> } = { answer: (send) => send() };
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  window.document.body.innerHTML = '<div id="sidebar"><div id="project-list"></div><div id="chat-list"></div></div>';
  const page = window as unknown as Record<string, unknown>;
  const alert = vi.fn();
  page.alert = alert;
  page.fetch = async (path: string, init: { method?: string; body?: string } = {}): Promise<Reply> => {
    const req: Sent = { method: init.method ?? "GET", path, ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    sent.push(req);
    return control.answer(async () => {
      const res = mockResponse();
      const handled = await handleSessionRoutes(req.method, new URL(path, "http://127.0.0.1"), mockJsonRequest(req.body ?? {}), res.res, ctx, "operator");
      if (!handled) throw new Error(`no route for ${req.method} ${path}`);
      const { status, body } = res;
      return { ok: status === 200, status: status!, json: async () => JSON.parse(body) };
    }, req);
  };
  window.eval(PAGE);
  for (const source of scripts) window.eval(source);
  page.seed = {
    projects: PROJECTS,
    chats: [{ id: "c1", title: "Beds", createdAt: 1, updatedAt: opts.localUpdatedAt ?? 5, messages: [], ...(opts.draft ? {} : { serverBacked: true }), ...(opts.local ? { projectId: opts.local } : {}) }],
  };
  window.eval("chats = seed.chats; projects = seed.projects; renderSidebar();");

  const shownIn = () => {
    const row = window.document.querySelector(".chat-item");
    if (!row) return "nowhere";
    return row.closest(".project-chats") ? "project" : "loose";
  };
  const click = (selector: string) => (window.document.querySelector(selector) as unknown as { click(): void }).click();
  const pick = (label: string) => {
    const items = [...window.document.querySelectorAll(".sidebar-menu [role=menuitem]")] as unknown as Array<{ textContent: string; click(): void }>;
    const item = items.find((i) => i.textContent === label);
    if (!item) throw new Error(`no menu item "${label}"`);
    item.click();
  };
  return {
    sent, control, alert, shownIn,
    chat: () => window.eval("chats.find(c => c.id === 'c1')") as unknown as PageChat,
    stored: () => stored.get("c1"),
    sync: () => window.eval("syncChatsFromServer()") as unknown as Promise<void>,
    hydrate: () => window.eval("hydrateChat(chats[0])") as unknown as Promise<void>,
    /** Through the menu, as the user does it; resolves when the move is over. */
    move: async (label: string) => {
      const real = page.moveChat as (...args: unknown[]) => unknown;
      let done: unknown;
      page.moveChat = (...args: unknown[]) => { done = real(...args); };
      click(".chat-item .sidebar-more-btn");
      pick("Move to project…");
      pick(label);
      page.moveChat = real;
      await done;
    },
  };
}

afterEach(() => _resetSessionProjectsForTest());

const patches = (sent: Sent[]) => sent.filter((r) => r.method !== "GET");

describe("Remove from project", () => {
  it("is saved on the server, and the next sync leaves the chat out", async () => {
    const s = setup({ server: "p1", local: "p1" });
    expect(s.shownIn()).toBe("project");
    await s.move("Remove from project");
    await s.sync();
    expect(s.chat().projectId).toBeUndefined();
    expect(s.shownIn()).toBe("loose");
    expect(patches(s.sent)).toEqual([{ method: "PATCH", path: "/api/sessions/c1", body: { projectId: null } }]);
    expect(s.stored()?.projectId).toBeUndefined();
    expect(s.alert).not.toHaveBeenCalled();
  });

  it.each([
    ["as new as the server's", 5],
    ["older than the server's", 4],
  ])("is not undone by a list the server sent before it, with a local copy %s", async (_label, localUpdatedAt) => {
    const s = setup({ server: "p1", local: "p1", localUpdatedAt });
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    s.control.answer = async (send, req) => {
      const reply = await send();
      if (req.method === "GET") await held;
      return reply;
    };
    const sync = s.sync();
    await vi.waitFor(() => expect(s.sent).toHaveLength(1));
    await s.move("Remove from project");
    release();
    await sync;
    expect(s.chat().projectId).toBeUndefined();
    await s.sync();
    expect(s.shownIn()).toBe("loose");
  });

  it("is not undone by the chat's own body, asked for before it", async () => {
    const s = setup({ server: "p1", local: "p1" });
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    s.control.answer = async (send, req) => {
      const reply = await send();
      if (req.method !== "GET") return reply;
      const body = await reply.json();
      await held;
      return { ...reply, json: async () => body };
    };
    const hydrate = s.hydrate();
    await vi.waitFor(() => expect(s.sent).toHaveLength(1));
    await s.move("Remove from project");
    release();
    await hydrate;
    expect(s.chat().projectId).toBeUndefined();
  });

  it("keeps the chat in its project and says why when the server refuses", async () => {
    const s = setup({ server: "p1", local: "p1" });
    s.control.answer = async (send, req) => req.method === "PATCH"
      ? { ok: false, status: 403, json: async () => ({ error: "Not allowed here" }) } : send();
    await s.move("Remove from project");
    expect(s.shownIn()).toBe("project");
    expect(s.alert).toHaveBeenCalledTimes(1);
    expect(s.alert.mock.calls[0][0]).toContain("Not allowed here");
    await s.sync();
    expect(s.chat().projectId).toBe("p1");
  });

  it("keeps the chat in its project and says so when the server cannot be reached", async () => {
    const s = setup({ server: "p1", local: "p1" });
    s.control.answer = async () => { throw new TypeError("Failed to fetch"); };
    await s.move("Remove from project");
    expect(s.shownIn()).toBe("project");
    expect(s.chat().projectId).toBe("p1");
    expect(s.alert).toHaveBeenCalledTimes(1);
    expect(s.alert.mock.calls[0][0]).toContain("Failed to fetch");
  });

  it("works on a new chat the server has no record of yet", async () => {
    const s = setup({ draft: true, local: "p1" });
    await s.move("Remove from project");
    expect(s.shownIn()).toBe("loose");
    expect(s.alert).not.toHaveBeenCalled();
  });
});

describe("Move to project", () => {
  it.each([
    ["into a project", undefined],
    ["from one project to another", "p1"],
  ])("moves a chat %s, and a sync keeps it there", async (_label, from) => {
    const s = setup({ server: from, local: from });
    await s.move("Shop");
    await s.sync();
    expect(s.chat().projectId).toBe("p2");
    expect(s.shownIn()).toBe("project");
    expect(s.stored()?.projectId).toBe("p2");
    expect(s.alert).not.toHaveBeenCalled();
  });

  it.each([
    ["into another project", "p2"],
    ["out of its project", undefined],
  ])("follows a chat moved on the server, by the agent or another window, %s", async (_label, to) => {
    const s = setup({ server: "p1", local: "p1" });
    await s.move("Shop");
    await s.move("Garden");
    const chat = s.stored()!;
    chat.projectId = to;
    chat.filedAt = chat.filedAt! + 1;
    await s.sync();
    expect(s.chat().projectId).toBe(to);
    expect(s.shownIn()).toBe(to ? "project" : "loose");
    // And a later move made here is not taken back by that one.
    await s.move("Garden");
    await s.sync();
    expect(s.chat().projectId).toBe("p1");
  });

  it("still heals a local copy that lost its project", async () => {
    const s = setup({ server: "p1" });
    await s.sync();
    expect(s.chat().projectId).toBe("p1");
  });
});

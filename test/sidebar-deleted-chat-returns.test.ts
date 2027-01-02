// An app's code session has one fixed id (`ide-<app>`). Deleted once, it left
// the sidebar again on every sync for 30 days, however much it was used since.
// Opening the app again takes the delete back, and so does a restore; nothing
// else does, so a deleted chat a late save lands in stays hidden. An agent asked
// for a deleted chat got the server to list it again and said it was restored,
// while this page's tombstone went on hiding it. Here the real sidebar, tombstone,
// sync and App IDE scripts run in a page whose fetch is answered by the real
// session routes over a real store on disk, and the real restore tool.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";

vi.mock("../src/memory/index-sync.js", async (orig) => ({ ...(await orig<object>()), repointFile: () => true }));
vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll: () => 0 }));

import { handleSessionRoutes } from "../src/routes/sessions.js";
import { SessionStore } from "../src/memory/session-store.js";
import type { ServerContext } from "../src/server-context.js";
import { bindChatRemoval, isListedChat } from "../src/session/remove.js";
import { sidebarRestoreChat } from "../src/tools/app-tools/restore-chat.js";
import type { Session } from "../src/types.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

const scripts = [
  "shared-escape.js", "shared-api.js", "app-state.js", "drag-order.js", "sidebar-order.js", "sidebar-mode.js", "sidebar-pins.js", "sidebar-menus.js",
  "app-sync.js", "app-sidebar-actions.js", "app-sidebar-render.js",
  "apps-ide-messaging.js", "apps-ide.js",
].map((name) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8"));

// The neighbours these scripts call.
const PAGE = `
  var API = '', AUTH_TOKEN = 't';
  function chatTitleSettled(c) { return c.title || ''; }
  function chatTitleHtml(c) { return esc(c.title || ''); }
  function navigate() {}
  function focusChatInput() {}
  function confirm() { return true; }
  // The App IDE's other scripts: preview, files, socket, model list.
  function pickerOff() {}
  function ideLoadFiles() {}
  function ideLoadPreview() {}
  function ideRefreshPreview() {}
  function ideAttachWsListener() {}
  function thinkingPhrase() { return 'Working'; }
  async function laxProviderRegistry() { return {}; }
`;

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 0, 10);

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-sidebar-deleted-"));
  vi.useFakeTimers({ toFake: ["Date"], now: START });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});
const later = (ms = 1000) => vi.setSystemTime(Date.now() + ms);

function setup(ids: string[]) {
  const sessionStore = new SessionStore(dataDir);
  const live = new Map<string, Session>();
  const ctx = {
    dataDir, sessionStore,
    getOrCreateSession: (id: string) => {
      const s = live.get(id) ?? sessionStore.load(id) ?? { id, title: "New Chat", messages: [], createdAt: Date.now(), updatedAt: Date.now() };
      live.set(id, s);
      return s;
    },
    saveSession: async (s: Session) => { sessionStore.save(s); },
    flushSession: async () => {},
    dropSession: (id: string) => { live.delete(id); },
    memoryIndex: { forgetChunksAtPath: () => 0, maintenanceDb: () => ({}) },
    chatWs: { getActiveChats: () => [] },
    broadcastAll: () => 0,
  } as unknown as ServerContext;

  bindChatRemoval(ctx);

  /** A message lands in a chat on the server, as a turn saves it. */
  const say = (id: string, content: string, role: "user" | "assistant" = "user") => {
    const s = ctx.getOrCreateSession(id);
    if (s.messages.length === 0) s.title = content;
    s.messages.push({ role, content });
    s.updatedAt = Date.now();
    sessionStore.save(s);
  };
  for (const id of ids) say(id, `first in ${id}`);

  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  window.document.body.innerHTML = '<div id="sidebar"><div id="project-list"></div><div id="chat-list"></div></div><div id="apps-ide"><div id="ide-chat-messages"></div></div>';
  const page = window as unknown as Record<string, unknown>;
  const net = { deletesArrive: true };
  const answering = new Set<Promise<unknown>>();
  /** Everything the page has asked for is answered. */
  const settled = async () => { do { await Promise.all(answering); await new Promise((r) => setTimeout(r, 0)); } while (answering.size); };
  page.Date = Date;
  page.BroadcastChannel = undefined;
  page.fetch = (path: string, init: { method?: string } = {}) => {
    const reply = (async () => {
      const method = init.method ?? "GET";
      if (method === "DELETE" && !net.deletesArrive) throw new TypeError("Failed to fetch");
      if (!path.startsWith("/api/sessions")) return { ok: false, status: 404, json: async () => ({}) };
      const res = mockResponse();
      if (!await handleSessionRoutes(method, new URL(path, "http://127.0.0.1"), mockJsonRequest({}), res.res, ctx, "operator")) throw new Error(`no route for ${method} ${path}`);
      return { ok: res.status === 200, status: res.status, json: async () => JSON.parse(res.body) };
    })();
    const done: Promise<unknown> = reply.catch(() => {}).finally(() => answering.delete(done));
    answering.add(done);
    return reply;
  };
  window.eval(PAGE);
  // One eval, as the page's scripts share one scope for their top-level `let`s.
  window.eval([...scripts, "function shownChatIds() { return JSON.stringify(chats.map(c => c.id)); }"].join("\n;\n"));

  const run = async (js: string) => { window.eval(js); await settled(); };
  const arg = JSON.stringify;
  return {
    say, net,
    sync: () => run("syncChatsFromServer()"),
    remove: (id: string) => run(`removeChat(${arg(id)})`),
    erase: (id: string) => run(`eraseChat(${arg(id)})`),
    /** The Quick app editor, and the Edit button's code session. */
    openEditor: (app: string) => run(`enterIdeView(${arg(app)}, ${arg(app)}, ${arg(`/apps/${app}/index.html`)})`),
    openCodeSession: (app: string) => run(`openAppCodeSession(${arg(app)})`),
    freshChat: () => run("ideFreshChat()"),
    /** What the Apps page runs after a page reload. */
    restoreEditor: async () => {
      expect(window.eval("ideRestoreSession()")).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      await settled();
    },
    inSidebar: () => (JSON.parse(window.eval("shownChatIds()") as unknown as string) as string[]).sort(),
    rows: () => window.document.querySelectorAll("#sidebar .chat-item").length,
    tombstones: () => JSON.parse(window.localStorage.getItem("lax_deleted_sessions") ?? "{}") as Record<string, number>,
    setTombstones: (at: Record<string, number>) => window.localStorage.setItem("lax_deleted_sessions", arg(at)),
    listed: () => sessionStore.list().filter(isListedChat).map((m) => m.id),
    /** The agent brings the chat back. */
    restore: async (id: string) => { expect((await sidebarRestoreChat.execute({ chat: id })).isError).toBeFalsy(); },
  };
}
type Page = ReturnType<typeof setup>;

const OPENERS: Array<[string, (s: Page) => Promise<void>]> = [
  ["the app editor", (s) => s.openEditor("shop")],
  ["the Edit button", (s) => s.openCodeSession("shop")],
];

/** Used again: a message is saved, and the session stays through what follows. */
async function expectBackForGood(s: Page) {
  later();
  s.say("ide-shop", "make the header blue");
  await s.sync();
  expect(s.inSidebar()).toContain("ide-shop");
  await s.sync();
  expect(s.inSidebar()).toContain("ide-shop");
  s.say("chat-other", "hello");
  await s.sync();
  later();
  await s.remove("chat-other");
  await s.sync();
  expect(s.inSidebar()).toEqual(["ide-shop"]);
  expect(Object.keys(s.tombstones())).toEqual(["chat-other"]);
}

describe.each(OPENERS)("a deleted app session opened again from %s", (_from, open) => {
  it("is back in the sidebar and stays", async () => {
    const s = setup(["ide-shop"]);
    await s.sync();
    later();
    await s.remove("ide-shop");
    await s.sync();
    expect(s.inSidebar()).toEqual([]);
    later();
    await open(s);
    await expectBackForGood(s);
  });

  it("is back after it was erased", async () => {
    const s = setup(["ide-shop"]);
    await s.sync();
    later();
    await s.erase("ide-shop");
    expect(Object.keys(s.tombstones())).toEqual(["ide-shop"]);
    later();
    await open(s);
    await expectBackForGood(s);
  });

  it("is back after it was deleted before the server had saved it", async () => {
    const s = setup([]);
    await s.openCodeSession("shop");
    later();
    await s.remove("ide-shop");
    expect(Object.keys(s.tombstones())).toEqual(["ide-shop"]);
    later();
    await open(s);
    await expectBackForGood(s);
  });

  it("leaves every other deleted chat deleted", async () => {
    const s = setup(["ide-shop", "ide-blog", "chat-a"]);
    await s.sync();
    later();
    for (const id of ["ide-shop", "ide-blog", "chat-a"]) await s.remove(id);
    later();
    await open(s);
    expect(Object.keys(s.tombstones()).sort()).toEqual(["chat-a", "ide-blog"]);
  });

  it("is hidden again when it is deleted again", async () => {
    const s = setup(["ide-shop"]);
    await s.sync();
    await s.remove("ide-shop");
    later();
    await open(s);
    s.say("ide-shop", "one more thing");
    await s.sync();
    later();
    s.net.deletesArrive = false;
    await s.remove("ide-shop");
    await s.sync();
    expect(s.listed()).toEqual(["ide-shop"]);
    expect(s.inSidebar()).toEqual([]);
  });
});

describe("the app editor", () => {
  it("brings the session back when its chat is started fresh after the delete", async () => {
    const s = setup(["ide-shop"]);
    await s.sync();
    later();
    await s.remove("ide-shop");
    later();
    await s.openEditor("shop");
    await s.freshChat();
    await expectBackForGood(s);
  });

  it("brings the session back when a page reload puts the editor back up", async () => {
    const s = setup(["ide-shop"]);
    await s.openEditor("shop");
    await s.sync();
    later();
    await s.remove("ide-shop");
    await s.restoreEditor();
    await expectBackForGood(s);
  });
});

describe("a deleted chat the agent restores", () => {
  it("is back in the sidebar and stays, and the other deleted one does not return", async () => {
    const s = setup(["chat-a", "chat-b"]);
    await s.sync();
    later();
    await s.remove("chat-a");
    await s.remove("chat-b");
    later();
    await s.restore("chat-a");
    await s.sync();
    await s.sync();
    expect(s.inSidebar()).toEqual(["chat-a"]);
    expect(Object.keys(s.tombstones())).toEqual(["chat-b"]);
  });

  it("is back when the server already listed it and only this page hid it", async () => {
    const s = setup(["chat-a", "chat-b"]);
    await s.sync();
    later();
    await s.remove("chat-a");
    s.net.deletesArrive = false;
    await s.remove("chat-b");
    later();
    s.say("chat-a", "a late reply", "assistant");
    await s.sync();
    expect(s.listed().sort()).toEqual(["chat-a", "chat-b"]);
    expect(s.inSidebar()).toEqual([]);
    later();
    await s.restore("chat-a");
    await s.restore("chat-b");
    await s.sync();
    expect(s.inSidebar()).toEqual(["chat-a", "chat-b"]);
  });

  it("is hidden again when it is deleted again, whatever is saved in it after", async () => {
    const s = setup(["chat-a"]);
    await s.sync();
    later();
    await s.remove("chat-a");
    later();
    await s.restore("chat-a");
    await s.sync();
    later();
    await s.remove("chat-a");
    later();
    s.say("chat-a", "a late reply", "assistant");
    await s.sync();
    expect(s.listed()).toEqual(["chat-a"]);
    expect(s.inSidebar()).toEqual([]);
  });
});

describe("a deleted chat nobody opened again stays hidden", () => {
  it.each([
    ["nothing more is saved in it", null],
    ["the turn it was deleted in finishes", "the reply"],
    ["a worker's report lands in it", "[worker] done"],
  ])("when %s", async (_label, late) => {
    const s = setup(["chat-a", "ide-shop"]);
    await s.sync();
    later();
    await s.remove("chat-a");
    await s.remove("ide-shop");
    later();
    if (late) {
      for (const id of ["chat-a", "ide-shop"]) s.say(id, late, "assistant");
      expect(s.listed().sort()).toEqual(["chat-a", "ide-shop"]);
    }
    await s.sync();
    await s.sync();
    expect(s.inSidebar()).toEqual([]);
    expect(Object.keys(s.tombstones()).sort()).toEqual(["chat-a", "ide-shop"]);
  });

  it("when another app is opened", async () => {
    const s = setup(["ide-shop"]);
    await s.sync();
    await s.remove("ide-shop");
    later();
    s.say("ide-shop", "the reply", "assistant");
    await s.openEditor("blog");
    await s.openCodeSession("blog");
    await s.sync();
    expect(s.inSidebar()).toEqual(["ide-blog"]);
  });

  it("past 30 days, until the next delete prunes its tombstone", async () => {
    const s = setup(["chat-a"]);
    s.setTombstones({ "chat-a": START - 31 * DAY, "ide-shop": START });
    await s.openEditor("shop");
    await s.sync();
    expect(s.inSidebar()).toEqual([]);
    await s.remove("chat-z");
    await s.sync();
    expect(s.inSidebar()).toEqual(["chat-a"]);
  });
});

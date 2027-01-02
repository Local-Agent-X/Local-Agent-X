// Dragging the sidebar's rows (public/js/sidebar-order.js over drag-order.js):
// the real sidebar scripts draw both sides, rows are dragged with the browser's
// own events, and what shows after, and what is saved, is read back.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const scripts = [
  "shared-escape.js", "drag-order.js", "sidebar-order.js", "sidebar-mode.js", "sidebar-pins.js", "sidebar-menus.js",
  "app-sidebar-actions.js", "app-sidebar-render.js",
].map((name) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8"));

const PAGE = `
  var chats = [], projects = [], codeFolders = [], activeChat = null, pinnedChatIds = [];
  var expandedProjects = new Set(), projectLastAccessed = {};
  function touchProject() {}
  function selectChat() {}
  function chatTitleSettled(c) { return c.title || ''; }
  function chatTitleHtml(c) { return esc(c.title || ''); }
`;

type Row = { id: string; title?: string; name?: string; projectId?: string; mode?: string; updatedAt?: number; startedFrom?: string; workspace?: string };
type El = Element & { dispatchEvent(e: unknown): boolean; focus(): void; click(): void; getBoundingClientRect: () => unknown };
const DAY = 86_400_000;

function setup(state: { chats?: Row[]; projects?: Row[]; codeFolders?: Row[]; pinned?: string[]; side?: "chat" | "code"; order?: Record<string, string[]>; refuse?: boolean }) {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const page = window as unknown as Record<string, unknown>;
  window.document.body.innerHTML = '<div id="sidebar"><div id="project-list"></div><div id="chat-list"></div></div><div id="outside"></div>';
  const saved: Array<{ list: string; ids: string[] }> = [];
  const alerts: string[] = [];
  page.alert = (text: string) => alerts.push(text);
  page.apiFetch = async (_path: string, init: { body: string }) => { saved.push(JSON.parse(init.body)); return state.refuse ? { ok: false, status: 500 } : { ok: true }; };
  page.apiJson = async () => ({ order: state.order ?? {} });
  window.eval(PAGE);
  for (const source of scripts) window.eval(source);
  page.seed = state;
  window.eval(`
    chats = seed.chats || []; projects = seed.projects || []; codeFolders = seed.codeFolders || []; pinnedChatIds = seed.pinned || [];
    expandedProjects = new Set(projects.map(p => p.id));
    sidebarMode = seed.side || 'chat';
    renderSidebar();
  `);
  const rows = (list: string) => [...window.document.querySelectorAll("[data-order-list]")]
    .filter((el) => el.getAttribute("data-order-list") === list)
    .flatMap((el) => [...el.children].filter((c) => c.hasAttribute("data-order-id"))) as unknown as El[];
  const ids = (list: string) => rows(list).map((el) => el.getAttribute("data-order-id"));
  const row = (id: string) => {
    const el = [...window.document.querySelectorAll("[data-order-id]")].find((r) => r.getAttribute("data-order-id") === id);
    if (!el) throw new Error(`no row ${id}`);
    return el as unknown as El;
  };
  const fire = (el: El, type: string, clientY = 0) => {
    const e = new window.Event(type, { bubbles: true, cancelable: true });
    el.dispatchEvent(Object.assign(e, { clientX: 0, clientY }));
    return e.defaultPrevented;
  };
  /** Over the lower half of `to`, or its upper half with "above". */
  const over = (to: string, side: "above" | "below") => {
    const el = row(to);
    el.getBoundingClientRect = () => ({ top: 100, height: 20, left: 0, width: 100 });
    return fire(el, "dragover", side === "above" ? 101 : 119);
  };
  const drag = (id: string, to: string, side: "above" | "below") => {
    const el = row(id);
    fire(el, "dragstart");
    const allowed = over(to, side);
    fire(el, "dragend");
    return allowed;
  };
  const key = (from: El, name: string) => from.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, altKey: true, bubbles: true, cancelable: true }));
  return {
    window, page, saved, alerts, ids, row, fire, over, drag, key,
    start: () => window.eval("startSidebarOrder()") as unknown as Promise<void>,
    render: () => window.eval("renderSidebar()"),
    labels: () => [...window.document.querySelectorAll(".chat-group-label")].map((el) => el.firstChild?.textContent?.trim()),
    menu: (button: string) => {
      (window.document.querySelector(button) as unknown as El).click();
      return [...window.document.querySelectorAll(".sidebar-menu [role=menuitem]")] as unknown as El[];
    },
  };
}

const now = Date.now();
const three = (): Row[] => [{ id: "a", title: "A", updatedAt: now }, { id: "b", title: "B", updatedAt: now - 1 }, { id: "c", title: "C", updatedAt: now - 30 * DAY }];

describe("the Chat side", () => {
  it("lists the latest first under the days until a chat is dragged, then in the user's order", async () => {
    const s = setup({ chats: three() });
    await s.start();
    expect(s.ids("chats")).toEqual(["a", "b", "c"]);
    expect(s.labels()).toEqual(["Today", "Older"]);
    s.drag("c", "a", "above");
    expect(s.saved).toEqual([{ list: "chats", ids: ["c", "a", "b"], move: { id: "c", after: null } }]);
    expect(s.ids("chats")).toEqual(["c", "a", "b"]);
    expect(s.labels()).toEqual(["Your order"]);
  });

  it("a chat used again stays put, a new one goes on top, and Sort by latest gives the days back", async () => {
    const s = setup({ chats: three(), order: { chats: ["c", "b", "a"] } });
    await s.start();
    s.window.eval("chats.unshift({ id: 'new', title: 'New', updatedAt: Date.now() }); chats.find(c => c.id === 'a').updatedAt = Date.now() + 5; renderSidebar()");
    expect(s.ids("chats")).toEqual(["new", "c", "b", "a"]);
    (s.window.document.querySelector(".chat-order-reset") as unknown as El).click();
    expect(s.saved).toEqual([{ list: "chats", ids: [] }]);
    expect(s.labels()).toEqual(["Today", "Older"]);
  });

  it("keeps a chat among those beside it: not into a project, nor out of one, nor across the pins", async () => {
    const s = setup({
      chats: [...three(), { id: "p1", title: "In", projectId: "p" }, { id: "p2", title: "In too", projectId: "p" }, { id: "pin", title: "Pinned" }],
      projects: [{ id: "p", name: "Shop" }], pinned: ["pin"],
    });
    await s.start();
    expect(s.drag("a", "p1", "above")).toBe(false);
    expect(s.drag("p1", "a", "above")).toBe(false);
    expect(s.drag("a", "pin", "above")).toBe(false);
    expect(s.saved).toEqual([]);
    expect(s.ids("in:p")).toEqual(["p1", "p2"]);
    s.drag("p2", "p1", "above");
    expect(s.saved).toEqual([{ list: "in:p", ids: ["p2", "p1"], move: { id: "p2", after: null } }]);
  });

  it("moves a project, keeping the ones behind More in the saved order, and then shows them all", async () => {
    const projects = ["1", "2", "3", "4", "5"].map((n, i) => ({ id: `p${n}`, name: n, updatedAt: 10 - i }));
    const s = setup({ projects });
    await s.start();
    expect(s.ids("projects")).toEqual(["p1", "p2", "p3", "p4"]);
    s.drag("p4", "p1", "above");
    expect(s.saved).toEqual([{ list: "projects", ids: ["p4", "p1", "p2", "p3", "p5"], move: { id: "p4", after: null } }]);
    expect(s.ids("projects")).toEqual(["p4", "p1", "p2", "p3", "p5"]);
  });
});

describe("the Code side", () => {
  const code = (id: string, projectId?: string, more: Partial<Row> = {}): Row => ({ id, title: id, mode: "code", ...(projectId ? { projectId } : {}), ...more });
  const folders = [{ id: "f1", name: "api", workspace: "/api" }, { id: "f2", name: "web", workspace: "/web" }];

  it("moves a folder with its sessions, over another folder's sessions too", async () => {
    const s = setup({ side: "code", codeFolders: folders, chats: [code("s1", "f1"), code("s2", "f2")] });
    await s.start();
    s.fire(s.row("f1"), "dragstart");
    const web = s.row("f2");
    web.getBoundingClientRect = () => ({ top: 0, height: 100, left: 0, width: 100 });
    s.fire(s.row("s2"), "dragover", 90);
    s.fire(s.row("f1"), "dragend");
    expect(s.saved).toEqual([{ list: "code-folders", ids: ["f2", "f1"], move: { id: "f1", after: "f2" } }]);
    expect(s.ids("code-folders")).toEqual(["f2", "f1"]);
    expect(s.row("f1").textContent).toContain("s1");
  });

  it("moves a session inside its folder only, the ones it started along with it", async () => {
    const s = setup({ side: "code", codeFolders: folders, chats: [code("s1", "f1"), code("s2", "f1"), code("lead", "f1", { startedFrom: "s1" }), code("other", "f2"), code("loose")] });
    await s.start();
    expect(s.drag("s1", "other", "below")).toBe(false);
    expect(s.drag("s1", "loose", "below")).toBe(false);
    s.drag("s1", "s2", "below");
    expect(s.saved).toEqual([{ list: "in:f1", ids: ["s2", "s1"], move: { id: "s1", after: "s2" } }]);
    expect(s.row("s1").textContent).toContain("lead");
  });

  it("offers the latest first again in a folder's menu, for its sessions and for the folders", async () => {
    const s = setup({ side: "code", codeFolders: folders, chats: [code("s1", "f1")], order: { "in:f1": ["s1"], "code-folders": ["f1", "f2"] } });
    await s.start();
    const items = s.menu(".code-group-header .sidebar-more-btn");
    expect(items.map((i) => i.textContent)).toEqual(["New session", "Copy path", "Sort chats by latest", "Sort folders by latest", "Remove from sidebar"]);
    items[3].click();
    expect(s.saved).toEqual([{ list: "code-folders", ids: [] }]);
  });
});

describe("moving a row", () => {
  it("with Alt and an arrow key, the focus staying on it for the next press", async () => {
    const s = setup({ chats: three() });
    await s.start();
    (s.row("c").querySelector(".sidebar-more-btn") as unknown as El).focus();
    s.key(s.window.document.activeElement as unknown as El, "ArrowUp");
    s.key(s.window.document.activeElement as unknown as El, "ArrowUp");
    expect(s.ids("chats")).toEqual(["c", "a", "b"]);
    s.key(s.window.document.activeElement as unknown as El, "ArrowUp");
    expect(s.saved).toHaveLength(2);
  });

  it("is not interrupted by a list that changes meanwhile; the change shows once it is dropped", async () => {
    const s = setup({ chats: three() });
    await s.start();
    const held = s.row("a");
    s.fire(held, "dragstart");
    s.window.eval("chats.push({ id: 'd', title: 'D', updatedAt: 1 })");
    s.render();
    expect(held.isConnected).toBe(true);
    s.fire(held, "dragend");
    expect(s.saved).toEqual([]);
    expect(s.ids("chats")).toEqual(["a", "b", "c", "d"]);
  });

  it("puts the old order back and says so when it cannot be saved", async () => {
    const s = setup({ chats: three(), refuse: true });
    await s.start();
    s.drag("c", "a", "above");
    await new Promise((r) => setTimeout(r, 0));
    expect(s.ids("chats")).toEqual(["a", "b", "c"]);
    expect(s.alerts[0]).toContain("new order");
  });
});

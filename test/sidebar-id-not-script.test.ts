// A session's id can hold a name the agent chose (an app's code session is
// ide-<folder name>). Here the real sidebar scripts draw the rows and every row,
// button and menu item is clicked with inline handlers running, as in the app
// window: an id must only ever travel as data, and arrive exactly as it was.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const script = (name: string) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8");
const scripts = [
  "shared-escape.js", "drag-order.js", "sidebar-order.js", "sidebar-mode.js", "sidebar-pins.js", "sidebar-menus.js",
  "app-sidebar-actions.js", "app-sidebar-render.js",
].map(script);

type Clickable = { click(): void; textContent: string };
type Row = { id: string; title?: string; name?: string; projectId?: string; mode?: string; archived?: boolean };

// The state app-state.js holds, and the neighbours these scripts call.
const PAGE = `
  var chats = [], projects = [], codeFolders = [], activeChat = null, pinnedChatIds = [];
  var expandedProjects = new Set(), projectLastAccessed = {};
  function touchProject() {}
  function navigate() {}
  function chatTitleSettled(c) { return c.title || ''; }
  function chatTitleHtml(c) { return esc(c.title || ''); }
`;

// Every action a row or menu item runs; each is replaced by a recorder.
const ACTIONS = [
  "selectChat", "toggleProject", "openProjectFromRow", "newChatInProject", "togglePinChat", "renameChat", "moveChatToCode", "exportChat",
  "archiveChat", "removeChat", "eraseChat", "moveChat", "addProjectFiles", "deleteProject", "newCodeSession",
  "copyCodeFolderPath", "removeCodeFolder", "hideAppsGroup",
];

function setup(state: { chats?: Row[]; projects?: Row[]; pinned?: string[]; expanded?: string[] }) {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const doc = window.document;
  doc.body.innerHTML = '<div id="sidebar"><div id="project-list"></div><div id="chat-list"></div></div>';
  const runtime = window as unknown as Record<string, unknown>;
  const planted = vi.fn();
  runtime.planted = planted;
  window.eval(PAGE);
  for (const source of scripts) window.eval(source);
  const calls: Array<{ name: string; args: unknown[] }> = [];
  for (const name of ACTIONS) {
    runtime[name] = (...args: unknown[]) => {
      // As the real ones do: a button's click must not also reach its row.
      const event = args.find((a) => typeof (a as Event)?.stopPropagation === "function") as Event | undefined;
      event?.stopPropagation();
      calls.push({ name, args: args.map((a) => (a === event ? "event" : a)) });
    };
  }
  runtime.seed = state;
  window.eval(`
    chats = seed.chats || []; projects = seed.projects || []; pinnedChatIds = seed.pinned || [];
    expandedProjects = new Set(seed.expanded || []);
    renderSidebar();
  `);
  const click = (selector: string) => {
    const el = doc.querySelector(selector) as unknown as Clickable | null;
    if (!el) throw new Error(`nothing matches ${selector}`);
    el.click();
  };
  const items = () => [...doc.querySelectorAll(".sidebar-menu [role=menuitem]")] as unknown as Clickable[];
  const pick = (label: string) => {
    const item = items().find((i) => i.textContent === label);
    if (!item) throw new Error(`no menu item "${label}" in ${items().map((i) => i.textContent).join(", ")}`);
    item.click();
  };
  const taken = () => calls.splice(0);
  /** Opens a menu, clicks each of its items once, and returns what each ran. */
  const pickEach = (open: () => void) => {
    open();
    const labels = items().map((i) => i.textContent);
    return labels.map((label) => {
      open();
      pick(label);
      return [label, ...taken()];
    });
  };
  const clean = () => {
    expect(planted).not.toHaveBeenCalled();
    expect(doc.querySelector(".planted-markup")).toBeNull();
  };
  return { window, doc, runtime, click, pick, pickEach, taken, clean, items };
}

const ids: Array<[string, string]> = [
  ["an ordinary id", "chat-todo_2"],
  ["a quote and script", "chat-x');planted('"],
  ["an already escaped quote and script", "chat-x&#39;);planted(&#39;"],
  ["a backslash, a quote and script", "chat-x\\');planted('"],
  ["a way out of the attribute", "chat-x\" onmouseover=\"planted()\" x=\""],
  ["markup", "chat-x\"><b class=\"planted-markup\" onclick=\"planted()\"></b>"],
];

const ran = (name: string, ...args: unknown[]) => ({ name, args });

describe.each(ids)("the sidebar with %s", (_label, id) => {
  it("opens a chat from its row, and runs each item of its ⋯ menu on that chat", () => {
    const s = setup({ chats: [{ id, title: "Planted", mode: "chat" }] });
    s.clean();
    s.click("#chat-list .chat-item");
    expect(s.taken()).toEqual([ran("selectChat", id)]);

    expect(s.pickEach(() => s.click("#chat-list .sidebar-more-btn"))).toEqual([
      ["Pin", ran("togglePinChat", id, "event")],
      ["Rename", ran("renameChat", id, "event")],
      ["Move to project…"],
      ["Continue in a code session", ran("moveChatToCode", id, "event")],
      ["Export", ran("exportChat", id, "event")],
      ["Archive", ran("archiveChat", id, "event")],
      ["Delete", ran("removeChat", id, "event")],
      ["Erase permanently…", ran("eraseChat", id, "event")],
    ]);
    s.clean();
  });

  it("moves a chat into and out of a project from the menu that opens at the same ⋯", () => {
    const s = setup({
      chats: [{ id, title: "Planted", mode: "chat", projectId: "p-now" }],
      projects: [{ id: "p-now", name: "Now" }, { id: `p-${id}`, name: "Other" }],
      expanded: ["p-now"],
    });
    const open = () => { s.click(".project-chats .sidebar-more-btn"); s.pick("Move to project…"); };
    expect(s.pickEach(open)).toEqual([
      ["Now", ran("moveChat", id, "p-now", "event")],
      ["Other", ran("moveChat", id, `p-${id}`, "event")],
      ["Remove from project", ran("moveChat", id, "", "event")],
    ]);
    s.clean();
  });

  it("opens a project and its chats from their rows, and runs each item of the project's menu on it", () => {
    const s = setup({
      chats: [{ id, title: "Planted", mode: "chat", projectId: id }],
      projects: [{ id, name: "Planted" }],
      expanded: [id],
    });
    s.clean();
    s.click(".project-item");
    s.click(".project-name");
    s.click(".project-new-chat");
    s.click(".project-chats .chat-item");
    expect(s.taken()).toEqual([ran("toggleProject", id), ran("openProjectFromRow", id, "event"), ran("newChatInProject", id, "event"), ran("selectChat", id)]);

    expect(s.pickEach(() => s.click(".project-item .sidebar-more-btn"))).toEqual([
      ["New chat", ran("newChatInProject", id, "event")],
      ["Pin", ran("togglePinChat", `project:${id}`, "event")],
      ["Add files…", ran("addProjectFiles", id, "event")],
      ["Delete project", ran("deleteProject", id, "event")],
    ]);
    s.clean();
  });

  // The Code side's rows are sidebar-mode.js's; the menus they open are drawn here.
  it("runs each item of a code session's and a code folder's menu on it", () => {
    const s = setup({});
    s.doc.body.insertAdjacentHTML("beforeend",
      '<button class="sidebar-more-btn" id="session" onclick="openCodeSessionMenu(testId,event)"></button>'
      + '<button class="sidebar-more-btn" id="folder" onclick="openCodeFolderMenu(testId,event)"></button>');
    s.runtime.testId = id;
    expect(s.pickEach(() => s.click("#session"))).toEqual([
      ["Pin", ran("togglePinChat", id, "event")],
      ["Rename", ran("renameChat", id, "event")],
      ["Delete", ran("removeChat", id, "event")],
      ["Erase permanently…", ran("eraseChat", id, "event")],
    ]);
    expect(s.pickEach(() => s.click("#folder"))).toEqual([
      ["New session", ran("newCodeSession", id)],
      ["Copy path", ran("copyCodeFolderPath", id)],
      ["Remove from sidebar", ran("removeCodeFolder", id, "event")],
    ]);
    s.clean();
  });

  it("offers a chat's two kinds of delete on that chat", () => {
    const s = setup({});
    s.doc.body.insertAdjacentHTML("beforeend", '<button id="del" onclick="deleteChat(testId,event)"></button>');
    s.runtime.testId = id;
    s.click("#del");
    s.clean();
    for (const el of [...s.doc.querySelectorAll(".projects-flyout-item")] as unknown as Clickable[]) el.click();
    expect(s.taken()).toEqual([ran("removeChat", id, "event"), ran("eraseChat", id, "event")]);
    s.clean();
  });

  it("opens a project from the full list, and scrolls to that project's row", async () => {
    const others = ["a", "b", "c", "d"].map((n) => ({ id: n, name: n, updatedAt: 5 }));
    const s = setup({ projects: [...others, { id, name: "Planted" }] });
    // As app-state.js does, opening a project brings it into the rows shown.
    s.window.eval("touchProject = (id) => { projectLastAccessed[id] = 10; }");
    s.click(".project-more");
    s.clean();
    const scrolled: string[] = [];
    (s.window.HTMLElement.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = function (this: { textContent: string }) {
      scrolled.push(this.textContent);
    };
    s.click(".projects-flyout-item:last-child");
    await vi.waitFor(() => expect(scrolled).toHaveLength(1));
    expect(scrolled[0]).toContain("Planted");
    expect(s.window.eval("[...expandedProjects]")).toEqual([id]);
    s.clean();
  });
});

describe("the sidebar's ⋯ menus", () => {
  it("offer Unpin and Unarchive on a chat that is pinned or archived", () => {
    const s = setup({ chats: [{ id: "c1", title: "One", mode: "chat", archived: true }], pinned: ["c1"] });
    s.window.eval("localStorage.setItem('lax_archived_open', '1'); renderSidebar()");
    s.click("#chat-list .sidebar-more-btn");
    expect(s.items().map((i) => i.textContent)).toEqual(expect.arrayContaining(["Unpin", "Unarchive"]));
  });

  it("close on an item that has nothing to do", () => {
    const s = setup({ chats: [{ id: "c1", title: "One", mode: "chat" }] });
    s.click("#chat-list .sidebar-more-btn");
    s.pick("Move to project…");
    s.pick("No projects yet");
    expect(s.items()).toEqual([]);
    expect(s.taken()).toEqual([]);
  });

  it("hide the Apps group", () => {
    const s = setup({});
    s.doc.body.insertAdjacentHTML("beforeend", '<button class="sidebar-more-btn" id="apps" onclick="openAppsGroupMenu(event)"></button>');
    expect(s.pickEach(() => s.click("#apps"))).toEqual([["Hide from sidebar", ran("hideAppsGroup")]]);
  });
});

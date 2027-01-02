// The sidebar's Chat / Code toggle (public/js/sidebar-mode.js). A session is a
// chat or a code session (src/session/mode.ts); each side lists only its own,
// and the code side groups code sessions by the project folder they work in,
// with the App IDE's sessions under Apps.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
// The ⋯ menus and the folder fold the rows call into load right after it; a
// row draws its title through chat-title-typing.js.
const src = readFileSync(join(here, "../public/js/sidebar-order.js"), "utf8")
  + ";\n" + readFileSync(join(here, "../public/js/sidebar-mode.js"), "utf8")
  + ";\n" + readFileSync(join(here, "../public/js/sidebar-pins.js"), "utf8")
  + ";\n" + readFileSync(join(here, "../public/js/sidebar-menus.js"), "utf8")
  + ";\n" + readFileSync(join(here, "../public/js/chat-title-typing.js"), "utf8");

type Chat = { id: string; title: string; mode?: string; projectId?: string; archived?: boolean; startedFrom?: string };
type Project = { id: string; name: string; workspace?: string; codeFolder?: boolean };

/** The module over a fake DOM: elements by id, each with a class list. */
function load(state: { chats: Chat[]; projects: Project[]; codeFolders?: Project[]; stored?: string; window?: Record<string, unknown>; route?: string }) {
  const els = new Map<string, { classes: Set<string>; textContent: string; innerHTML: string; attrs: Record<string, string> }>();
  const el = (id: string) => {
    if (!els.has(id)) els.set(id, { classes: new Set(), textContent: "", innerHTML: "", attrs: {} });
    const e = els.get(id)!;
    return {
      classList: { toggle: (c: string, on: boolean) => { if (on) e.classes.add(c); else e.classes.delete(c); } },
      setAttribute: (k: string, v: string) => { e.attrs[k] = v; },
      set textContent(v: string) { e.textContent = v; },
      set innerHTML(v: string) { e.innerHTML = v; },
    };
  };
  const listeners: Array<{ type: string; fn: (e: unknown) => void; capture: boolean }> = [];
  const document = {
    getElementById: el,
    addEventListener: (type: string, fn: (e: unknown) => void, capture?: boolean) => listeners.push({ type, fn, capture: !!capture }),
  };
  const store = new Map<string, string>(state.stored ? [["lax_sidebar_mode", state.stored]] : []);
  const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) };
  const esc = (s: string) => s;
  const renders: string[] = [];
  const renderSidebar = () => renders.push("sidebar");
  const selected: string[] = [];
  const selectChat = (id: string) => selected.push(id);
  const routes: string[] = [];
  let route = state.route ?? "chat";
  const navigate = (r: string) => { routes.push(r); route = r; };
  const currentRoute = () => route;
  // eslint-disable-next-line no-new-func
  const api = new Function("document", "localStorage", "window", "chats", "projects", "codeFolders", "activeChat", "pinnedChatIds", "esc", "renderSidebar", "selectChat", "navigate", "currentRoute",
    `${src}; return { chatModeOf, inSidebarMode, setSidebarMode, pickSidebarMode, renderCodeSidebar, newFromSidebar, paintAgentsButton, toggleCodeFolder, removeCodeFolder, hideAppsGroup, get mode() { return sidebarMode; } };`,
  )(document, localStorage, state.window ?? {}, state.chats, state.projects, state.codeFolders ?? [], null, [], esc, renderSidebar, selectChat, navigate, currentRoute);
  return { api, els, store, renders, listeners, selected, routes };
}

describe("sidebar-mode.js", () => {
  it("Chat or Code from the Agents hub goes back to the chat page; elsewhere it only switches the list", () => {
    const onHub = load({ chats: [], projects: [], route: "agents" });
    onHub.api.pickSidebarMode("code");
    expect(onHub.routes).toEqual(["chat"]);
    const onChat = load({ chats: [], projects: [], route: "chat" });
    onChat.api.pickSidebarMode("code");
    onChat.api.pickSidebarMode("chat");
    expect(onChat.routes).toEqual([]);
  });

  it("reads a session's mode from the server field, and an App IDE session by its id", () => {
    const { api } = load({ chats: [], projects: [] });
    expect(api.chatModeOf({ id: "chat-1" })).toBe("chat");
    expect(api.chatModeOf({ id: "chat-2", mode: "code" })).toBe("code");
    expect(api.chatModeOf({ id: "ide-todo" })).toBe("code");
  });

  it("opens on the side remembered last time, chat by default", () => {
    expect(load({ chats: [], projects: [] }).api.mode).toBe("chat");
    expect(load({ chats: [], projects: [], stored: "code" }).api.mode).toBe("code");
  });

  it("switching sides remembers it, relabels New, hides the chat-only sections and re-renders", () => {
    const { api, els, store, renders } = load({ chats: [], projects: [] });
    api.setSidebarMode("code");
    expect(store.get("lax_sidebar_mode")).toBe("code");
    expect(els.get("new-chat-label")!.textContent).toBe("New code session");
    for (const id of ["pinned-section", "agents-section", "projects-section", "mobile-section", "chats-header"]) {
      expect(els.get(id)!.classes.has("hidden-by-sidebar-mode"), id).toBe(true);
    }
    expect(els.get("sidebar-mode-code")!.attrs["aria-pressed"]).toBe("true");
    expect(renders).toContain("sidebar");
    api.setSidebarMode("chat");
    // The agents and rooms sit on the chat side, above the chats.
    for (const id of ["projects-section", "agents-section", "rooms-section"]) {
      expect(els.get(id)!.classes.has("hidden-by-sidebar-mode"), id).toBe(false);
    }
  });

  it("there is no Agents side any more: a stored one opens on Chat, and New makes a chat", () => {
    const made: string[] = [];
    const { api } = load({ chats: [], projects: [], stored: "agents" });
    expect(api.mode).toBe("chat");
    (globalThis as Record<string, unknown>).newChat = () => made.push("chat");
    try { api.newFromSidebar(); } finally { delete (globalThis as Record<string, unknown>).newChat; }
    expect(made).toEqual(["chat"]);
  });

  it("the bottom bar's Agents button shows drafts waiting, or a pulse while one works", () => {
    const { api, els } = load({ chats: [], projects: [] });
    api.paintAgentsButton(true, 3);
    const badge = els.get("agents-nav-badge")!;
    expect(badge.textContent).toBe("3");
    expect(badge.classes.has("waiting")).toBe(true);
    expect(badge.classes.has("working")).toBe(true);
    api.paintAgentsButton(true, 0);
    expect(badge.textContent).toBe("");
    expect(badge.classes.has("waiting")).toBe(false);
    api.paintAgentsButton(false, 0);
    expect(badge.classes.has("working")).toBe(false);
  });

  it("the code side lists your project folders, then Apps, then sessions with no folder", () => {
    const chats: Chat[] = [
      { id: "chat-a", title: "fix the build", mode: "code", projectId: "p1" },
      { id: "chat-b", title: "a chat", projectId: "p1" },
      { id: "ide-todo", title: "IMPORTANT: You are in IDE mode editing an app...", mode: "code" },
      { id: "chat-c", title: "stray", mode: "code" },
      { id: "chat-d", title: "old", mode: "code", projectId: "p1", archived: true },
    ];
    // p3 is a chat project whose folder points at an app the agent built (the
    // "Food Truck Tracker" that appeared on the code side): not a code folder.
    const { api } = load({
      chats,
      projects: [{ id: "p2", name: "no folder" }, { id: "p3", name: "Food Truck Tracker", workspace: "workspace/apps/food-truck-tracker" }],
      codeFolders: [{ id: "p1", name: "repo", workspace: "C:/repo", codeFolder: true }],
    });
    const target = { innerHTML: "" };
    api.renderCodeSidebar(target);
    const html = target.innerHTML;
    const at = (s: string) => html.indexOf(s);
    expect(at("<span>Project folders</span>")).toBeGreaterThan(-1);
    const repo = '<span class="code-group-name"><span class="section-chevron">&#9662;</span>repo</span>';
    expect(at(repo)).toBeGreaterThan(at("<span>Project folders</span>"));
    expect(at("fix the build")).toBeGreaterThan(at(repo));
    const apps = '<span class="code-group-name"><span class="section-chevron">&#9662;</span>Apps</span>';
    expect(at(apps)).toBeGreaterThan(at("fix the build"));
    // An App IDE session is named after its app, not its instruction block.
    expect(at(">todo<")).toBeGreaterThan(at(apps));
    expect(html).not.toContain("IMPORTANT:");
    expect(at('<span class="code-group-name">No folder</span>')).toBeGreaterThan(at(">todo<"));
    expect(at("stray")).toBeGreaterThan(at('<span class="code-group-name">No folder</span>'));
    expect(html).not.toContain("a chat");
    expect(html).not.toContain(">old<");
    expect(html).not.toContain('<span class="code-group-name">no folder</span>');
    expect(html).not.toContain("Food Truck Tracker");
    expect(html).toContain('onclick="addProjectFolder();event.stopPropagation()"');
  });

  it("Open in Code on an app's result opens that app's code session, and stops the click there", () => {
    const chats: Chat[] = [];
    const { api, listeners, selected } = load({ chats, projects: [] });
    const click = listeners.find((l) => l.type === "click")!;
    expect(click.capture).toBe(true);
    const btn = { getAttribute: (k: string) => (k === "data-open-code" ? "todo" : null) };
    let stopped = false;
    click.fn({ target: { closest: (sel: string) => (sel === "[data-open-code]" ? btn : null) }, preventDefault() {}, stopPropagation() { stopped = true; } });
    expect(selected).toEqual(["ide-todo"]);
    expect(chats[0]).toMatchObject({ id: "ide-todo", mode: "code" });
    expect(api.mode).toBe("code");
    expect(stopped).toBe(true);
  });

  it("leaves every other click alone", () => {
    const { listeners, selected } = load({ chats: [], projects: [] });
    let stopped = false;
    listeners[0].fn({ target: { closest: () => null }, preventDefault() {}, stopPropagation() { stopped = true; } });
    expect(selected).toEqual([]);
    expect(stopped).toBe(false);
  });

  it("a project folder folds its sessions shut from its heading, and stays folded", () => {
    const chats: Chat[] = [{ id: "chat-a", title: "fix the build", mode: "code", projectId: "p1" }];
    const { api, store } = load({ chats, projects: [], codeFolders: [{ id: "p1", name: "repo", codeFolder: true }] });
    const target = { innerHTML: "" };
    api.renderCodeSidebar(target);
    expect(target.innerHTML).toContain("fix the build");
    expect(target.innerHTML).toContain('onclick="toggleCodeFolder(\'p1\')"');
    api.toggleCodeFolder("p1");
    expect(JSON.parse(store.get("lax_code_folders_folded")!)).toEqual(["p1"]);
    api.renderCodeSidebar(target);
    expect(target.innerHTML).not.toContain("fix the build");
    expect(target.innerHTML).toContain('aria-expanded="false"');
    api.toggleCodeFolder("p1");
    api.renderCodeSidebar(target);
    expect(target.innerHTML).toContain("fix the build");
  });

  it("each folder and session has a ⋯ menu, and Remove from sidebar deletes only the folder's entry", async () => {
    const chats: Chat[] = [{ id: "chat-a", title: "fix the build", mode: "code", projectId: "p1" }];
    const { api } = load({ chats, projects: [], codeFolders: [{ id: "p1", name: "repo", codeFolder: true }] });
    const target = { innerHTML: "" };
    api.renderCodeSidebar(target);
    expect(target.innerHTML).toContain("openCodeFolderMenu('p1',event)");
    expect(target.innerHTML).toContain("openCodeSessionMenu('chat-a',event)");
    const g = globalThis as Record<string, unknown>;
    const calls: unknown[][] = [];
    g.deleteProject = (...a: unknown[]) => { calls.push(a); };
    try { await api.removeCodeFolder("p1", { stopPropagation() {} }); } finally { delete g.deleteProject; }
    expect(calls[0][0]).toBe("p1");
    expect(calls[0][2]).toMatch(/Remove repo from the sidebar\? The folder on disk is not touched/);
  });

  it("Apps folds, and its ⋯ hides it until an app is opened in Code again", () => {
    // Listed by its app's name, not its first message.
    const chats: Chat[] = [{ id: "ide-todo", title: "change app to dark mode", mode: "code" }];
    const { api, store, listeners } = load({ chats, projects: [] });
    const target = { innerHTML: "" };
    api.renderCodeSidebar(target);
    expect(target.innerHTML).toContain(">todo<");
    expect(target.innerHTML).not.toContain("dark mode");
    expect(target.innerHTML).toContain("openAppsGroupMenu(event)");
    expect(target.innerHTML).toContain('onclick="toggleCodeFolder(\'apps\')"');
    api.hideAppsGroup();
    expect(store.get("lax_code_apps_hidden")).toBe("1");
    api.renderCodeSidebar(target);
    expect(target.innerHTML).not.toContain("Apps");
    expect(target.innerHTML).not.toContain(">todo<");
    // Edit on an app (Open in Code) brings the group back.
    const btn = { getAttribute: (k: string) => (k === "data-open-code" ? "todo" : null) };
    listeners.find((l) => l.type === "click")!.fn({ target: { closest: (s: string) => (s === "[data-open-code]" ? btn : null) }, preventDefault() {}, stopPropagation() {} });
    api.renderCodeSidebar(target);
    expect(target.innerHTML).toContain(">todo<");
  });

  // A build's lead chat is started from the chat that started the build, and
  // is listed under it, as a collab's chats are under theirs.
  it("lists a session started from another under it, within its folder", () => {
    const chats: Chat[] = [
      { id: "chat-gpt", title: "Label Check Sol", mode: "code", projectId: "p1" },
      { id: "build-lead-1", title: "Build lead: label-check-sol", mode: "code", projectId: "p1", startedFrom: "chat-gpt" },
      { id: "chat-other", title: "another session", mode: "code", projectId: "p1" },
    ];
    const { api } = load({ chats, projects: [], codeFolders: [{ id: "p1", name: "label-check-sol", codeFolder: true }] });
    const target = { innerHTML: "" };
    api.renderCodeSidebar(target);
    const html = target.innerHTML;
    const order = ["Label Check Sol", "Build lead: label-check-sol", "another session"].map((t) => html.indexOf(t));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toMatch(/class="chat-item collab-sub "[^>]*>\s*<span class="chat-dot"><\/span>\s*<span class="chat-title"[^>]*><span data-title-of="build-lead-1">Build lead: label-check-sol/);
  });
});

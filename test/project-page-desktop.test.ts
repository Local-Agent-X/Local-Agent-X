// The Projects page and a project's own page (public/js/projects-view.js,
// project-page.js), with the sidebar that opens them: the app's own markup and
// scripts in a window, its requests answered by the real project, page and
// sidebar routes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { getRuntimeConfig, setRuntimeConfig } from "../src/config.js";
import { PROJECT_INSTRUCTIONS_MAX_CHARS, projectInstructions, saveProjectInstructions } from "../src/agent-store/project-instructions.js";
import { ProjectStore, type Project } from "../src/agent-store/index.js";
import { DOCUMENT_EXTENSIONS } from "../src/memory/project-docs/extract.js";
import { projectBriefPath } from "../src/memory/project-brief.js";
import type { ServerContext } from "../src/server-context.js";
import { jsonResponse } from "../src/server-utils.js";

vi.mock("../src/chat-ws/index.js", () => ({ broadcastAll: vi.fn() }));
const { handleProjectPageRoutes } = await import("../src/routes/agents/project-page.js");
const { handleProjectFileRoutes } = await import("../src/routes/agents/project-files.js");
const { handleProjectRoutes } = await import("../src/routes/agents/projects.js");
const { handlePreferencesRoutes } = await import("../src/routes/settings/preferences.js");

const read = (path: string) => readFileSync(join(process.cwd(), "public", path), "utf-8");
const html = read("app.html");
const BODY = html.slice(html.indexOf("<body"), html.lastIndexOf("</body>")).replace(/^<body[^>]*>/, "").replace(/<script[\s\S]*?<\/script>/g, "").replace(/<iframe[\s\S]*?<\/iframe>/g, "");
// One eval, in the page's order: its scripts share one scope for their top-level `const`s.
const SCRIPTS = [
  "shared-escape.js", "shared-api.js", "drag-order.js", "sidebar-order.js", "sidebar-mode.js", "sidebar-pins.js", "sidebar-menus.js",
  "app-sync.js", "app-sidebar-actions.js", "app-sidebar-render.js", "app-sidebar-project-files.js", "project-page.js", "projects-view.js",
  "settings-uploads.js", "app.js",
].map((name) => read(`js/${name}`)).join("\n;\n");

const PAGE = `
  var API = '', AUTH_TOKEN = 't', sent = [], chats = [], projects = [], codeFolders = [], activeChat = null, pinnedChatIds = [];
  var expandedProjects = new Set(), projectLastAccessed = {};
  function touchProject(id) { projectLastAccessed[id] = Date.now(); }
  function getDeletedIds() { return {}; }
  function saveChats() {} function saveProjects() {} function uid() { return 'new'; }
  function chatTitleSettled(c) { return c.title || ''; }
  function chatTitleHtml(c) { return esc(c.title || ''); }
  function timeAgo(ts) { return 'at ' + ts; }
  function md(text) { return '<p>' + esc(text) + '</p>'; }
  function renderMessages() {}
  function sendMessage(opts) { sent.push({ text: document.getElementById('msg-input').value, projectId: activeChat.projectId, opts: opts }); }
`;

const store = ProjectStore.getInstance();
const MAX = 100_000;
let root = "";
let saved: { config: ReturnType<typeof getRuntimeConfig>; dataDir: string | undefined };
let server: Server;
let origin = "";
let garden: Project;
let shop: Project;
/** Holds the answers to these requests back until it is let go. */
let hold: { matches: (method: string, path: string) => boolean; until: Promise<void> } | null = null;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "lax-project-desktop-"));
  saved = { config: getRuntimeConfig(), dataDir: process.env.LAX_DATA_DIR };
  process.env.LAX_DATA_DIR = join(root, "data");
  mkdirSync(join(root, "data"), { recursive: true });
  setRuntimeConfig({ ...saved.config, workspace: join(root, "workspace") });
  hold = null;
  for (const p of store.list()) store.delete(p.id);
  garden = store.create({ name: "Garden", description: "", agentIds: [] });
  shop = store.create({ name: "Shop <b>", description: "", agentIds: [] });
  const ctx = { projectStore: store, sessionStore: { list: () => [] }, config: { maxUploadBytes: MAX }, broadcastAll() {}, agentSync: { notifyChange() {} } } as unknown as ServerContext;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    for (const handle of [handleProjectPageRoutes, handleProjectFileRoutes, handleProjectRoutes, handlePreferencesRoutes]) {
      if (await handle(req.method!, url, req, res, ctx, "operator")) return;
    }
    jsonResponse(res, 404, { error: "no such route" }, req);
  });
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((down) => server.close(down));
  setRuntimeConfig(saved.config);
  if (saved.dataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = saved.dataDir;
  rmSync(root, { recursive: true, force: true });
});

type El = HTMLElement & HTMLTextAreaElement & HTMLButtonElement;

async function openApp(hash = "") {
  const window = new Window({ url: `http://127.0.0.1/${hash}`, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  window.document.body.innerHTML = BODY;
  const page = window as unknown as Record<string, unknown>;
  const alerts: string[] = [];
  const pending = new Set<Promise<unknown>>();
  const answered = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(origin + path, init);
    if (hold?.matches(init.method ?? "GET", path)) await hold.until;
    return r;
  };
  Object.assign(page, {
    FormData, alert: (text: string) => alerts.push(text), confirm: () => true, askText: async () => "Bakery",
    fetch: (path: string, init?: RequestInit) => {
      const asked = answered(path, init);
      pending.add(asked);
      void asked.finally(() => pending.delete(asked)).catch(() => {});
      return asked;
    },
    setInterval: () => 0,
  });
  window.eval(PAGE);
  window.eval(SCRIPTS);
  const now = Date.now();
  page.seed = [
    { id: "c-old", title: "Beds", projectId: garden.id, updatedAt: now - 9_000, messages: [] },
    { id: "c-new", title: "Seeds", projectId: garden.id, updatedAt: now + 60_000, messages: [] },
    { id: "loose", title: "Loose", updatedAt: now + 30_000, messages: [] },
  ];
  window.eval("chats = seed");
  const run = (js: string) => window.eval(js) as unknown as Promise<unknown>;
  const all = (selector: string) => [...window.document.querySelectorAll(selector)] as unknown as El[];
  const el = (id: string) => window.document.getElementById(id) as unknown as El;
  /** Until nothing it asked for is on its way. */
  const settled = async () => {
    do { await Promise.allSettled([...pending]); await new Promise((r) => setTimeout(r, 15)); } while (pending.size);
  };
  await run("syncProjectsFromServer()");
  await settled();
  return {
    run, all, el, settled, alerts,
    route: () => window.location.hash,
    click: async (target: string | El) => { (typeof target === "string" ? all(target)[0] : target).click(); await settled(); },
    write: (id: string, text: string) => { el(id).value = text; el(id).dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event); },
    row: (id: string) => all("#project-list .project-item").find((r) => r.dataset.projectId === id)!,
    sent: () => JSON.parse(window.eval("JSON.stringify(sent)") as unknown as string) as Array<Record<string, unknown>>,
    /** What a change made on the phone brings: the event every window is sent. */
    changed: async () => { await run("syncProjectsFromServer().then(() => laxProjects.changed())"); await settled(); },
  };
}
type App = Awaited<ReturnType<typeof openApp>>;
const openGarden = async (app: App) => { await app.click(app.row(garden.id).querySelector(".project-name") as unknown as El); };
const savedText = () => projectInstructions(store.get(garden.id)!);
const fromPhone = (text: string) => saveProjectInstructions(store, garden.id, text, savedText().version);

/** The file picker `press` opens, with `files` chosen in it. */
async function pickerOf(app: App, press: () => void, files: File[] = []) {
  const input = { files, click() {} } as unknown as { accept: string; onchange: () => Promise<void> };
  const { document } = (await app.run("window")) as { document: Document };
  const real = document.createElement;
  document.createElement = (() => input) as unknown as typeof real;
  try { press(); } finally { document.createElement = real; }
  return input;
}

describe("a project in the sidebar", () => {
  it("opens its page from its name with its chats unfolded, and still folds from the row", async () => {
    const app = await openApp();
    await openGarden(app);
    expect(app.route()).toBe(`#projects/${garden.id}`);
    expect(app.el("page-projects").classList.contains("active")).toBe(true);
    expect([app.el("projects-view").hidden, app.el("project-view").hidden, app.el("project-parts").hidden]).toEqual([true, false, false]);
    expect(app.el("project-name").textContent).toBe("Garden");
    expect(app.row(garden.id).className).toContain("expanded");
    await app.click(app.row(garden.id));
    expect(app.row(garden.id).className).not.toContain("expanded");
    // On its own page already: the name folds and unfolds too.
    await openGarden(app);
    expect(app.row(garden.id).className).toContain("expanded");
    expect(app.route()).toBe(`#projects/${garden.id}`);
  });

  it("comes back after a reload, and leaves for the chat page on the Code side", async () => {
    const app = await openApp(`#projects/${garden.id}`);
    expect(app.el("project-name").textContent).toBe("Garden");
    await app.run("pickSidebarMode('code')");
    expect(app.route()).toBe("#chat");
  });

  it("is pinned from its menu, in one list and one order with the chats, and opens from there", async () => {
    const app = await openApp();
    const pinned = () => app.all('[data-order-list="pinned-chats"] > .order-row').map((r) => r.dataset.orderId);
    await app.run("setChatPinned('loose', true)");
    await app.click(app.row(garden.id).querySelector(".sidebar-more-btn") as unknown as El);
    await app.click(app.all(".sidebar-menu [role=menuitem]").find((i) => i.textContent === "Pin")!);
    // Garden's newest chat is later than Loose.
    expect(pinned()).toEqual([`project:${garden.id}`, "loose"]);
    await app.run(`saveSidebarOrder('pinned-chats', ['loose', 'project:${garden.id}'], { id: 'loose', after: null })`);
    expect(pinned()).toEqual(["loose", `project:${garden.id}`]);
    const kept = (await (await fetch(`${origin}/api/sidebar/order`)).json()) as { pins: string[]; order: Record<string, string[]> };
    expect(kept).toMatchObject({ pins: ["loose", `project:${garden.id}`], order: { "pinned-chats": ["loose", `project:${garden.id}`] } });
    expect(app.row(garden.id)).toBeDefined();
    await app.run("setSidebarMode('code')");
    expect(pinned()).toEqual(["loose", `project:${garden.id}`]);
    await app.click(`[data-order-list="pinned-chats"] [data-project-id="${garden.id}"]`);
    expect([app.route(), await app.run("sidebarMode")]).toEqual([`#projects/${garden.id}`, "chat"]);
    expect(app.el("project-pin").textContent).toBe("Unpin");
    await app.click("#project-pin");
    expect(pinned()).toEqual(["loose"]);
  });
});

describe("the Projects page", () => {
  it("lists every project, the pinned ones first and marked, then the last used, and finds one by name", async () => {
    const app = await openApp();
    await app.run(`setChatPinned(projectPinId('${shop.id}'), true)`);
    await app.click(".projects-all");
    expect(app.route()).toBe("#projects");
    const cards = () => app.all(".project-card").map((c) => c.querySelector(".project-card-name")!.textContent);
    expect(cards()).toEqual(["Shop <b>", "Garden"]);
    expect(app.all(".project-card").map((c) => !!c.querySelector(".pin-icon"))).toEqual([true, false]);
    expect(app.all(".project-card .project-when").map((w) => w.textContent)).toEqual([expect.stringMatching(/^at \d+ · 0 chats$/), expect.stringMatching(/^at \d+ · 2 chats$/)]);
    app.write("projects-search", "SHOP");
    expect(cards()).toEqual(["Shop <b>"]);
    await app.click(".project-card");
    expect(app.route()).toBe(`#projects/${shop.id}`);
  });

  it("opens a new project's page, and goes back to the list when the open one is deleted", async () => {
    const app = await openApp("#projects");
    await app.run("newProject()");
    await app.settled();
    expect(app.el("project-name").textContent).toBe("Bakery");
    const id = app.route().split("/")[1];
    await app.run(`deleteProject('${id}', { stopPropagation() {} })`);
    await app.settled();
    expect(app.route()).toBe("#projects");
    expect(app.all(".project-card")).toHaveLength(2);
  });
});

describe("a project's instructions", () => {
  it("are saved with Save, and only when they differ and fit", async () => {
    const app = await openApp(`#projects/${garden.id}`);
    expect(app.el("project-instructions-save").disabled).toBe(true);
    app.write("project-instructions", "x".repeat(PROJECT_INSTRUCTIONS_MAX_CHARS + 1));
    expect([app.el("project-instructions-save").disabled, app.el("project-instructions-said").textContent]).toEqual([true, "Too long to save."]);
    app.write("project-instructions", "Answer in metric.");
    await app.click("#project-instructions-save");
    expect(savedText().text).toBe("Answer in metric.");
    expect([app.el("project-instructions-save").disabled, app.el("project-instructions-said").textContent]).toEqual([true, ""]);
  });

  it("typed and not saved stay through another page and a change from the phone to something else", async () => {
    const app = await openApp(`#projects/${garden.id}`);
    app.write("project-instructions", "Half a thou");
    await app.click(".project-back");
    await openGarden(app);
    await app.changed();
    expect([app.el("project-instructions").value, app.el("project-instructions-conflict").hidden, savedText().text]).toEqual(["Half a thou", true, ""]);
    await app.click("#project-instructions-cancel");
    expect(app.el("project-instructions").value).toBe("");
  });

  it("follow a change from the phone when nothing was typed here", async () => {
    const app = await openApp(`#projects/${garden.id}`);
    fromPhone("From the phone.");
    await app.changed();
    expect(app.el("project-instructions").value).toBe("From the phone.");
  });

  it.each([
    ["when the event says so", true],
    ["when Save is refused", false],
  ])("never write over a change made meanwhile unasked: %s", async (_label, told) => {
    const app = await openApp(`#projects/${garden.id}`);
    app.write("project-instructions", "Mine.");
    fromPhone("Theirs.");
    if (told) await app.changed(); else await app.click("#project-instructions-save");
    expect(savedText().text).toBe("Theirs.");
    expect([app.el("project-instructions-conflict").hidden, app.el("project-instructions-theirs").textContent, app.el("project-instructions").value]).toEqual([false, "Theirs.", "Mine."]);
    await app.click("#project-instructions-mine");
    expect([savedText().text, app.el("project-instructions-conflict").hidden]).toEqual(["Mine.", true]);
    app.write("project-instructions", "Mine again.");
    fromPhone("Theirs again.");
    await app.click("#project-instructions-save");
    await app.click("#project-instructions-keep");
    expect([savedText().text, app.el("project-instructions").value]).toEqual(["Theirs again.", "Theirs again."]);
  });

  it("typed while a save is on its way are kept as not saved yet", async () => {
    const app = await openApp(`#projects/${garden.id}`);
    let letGo = () => {};
    hold = { matches: (method) => method === "PUT", until: new Promise((r) => { letGo = r; }) };
    app.write("project-instructions", "One.");
    app.el("project-instructions-save").click();
    app.write("project-instructions", "One. Two.");
    letGo();
    await app.settled();
    expect([savedText().text, app.el("project-instructions").value, app.el("project-instructions-said").textContent]).toEqual(["One.", "One. Two.", "Not saved yet."]);
    await app.click("#project-instructions-save");
    expect(savedText().text).toBe("One. Two.");
  });
});

describe("the rest of a project's page", () => {
  it("adds files and removes one, in the page and the sidebar", async () => {
    const app = await openApp(`#projects/${garden.id}`);
    const files = [new File(["# Plan"], "plan & <i>.md"), new File(["no"], "run.exe"), new File(["x".repeat(MAX + 1)], "huge.txt")];
    const input = await pickerOf(app, () => app.el("project-files-add").click(), files);
    await input.onchange();
    await app.settled();
    expect(input.accept.split(",").sort()).toEqual([...DOCUMENT_EXTENSIONS].sort());
    expect(app.alerts[0]).toContain("huge.txt");
    expect(app.alerts[1]).toMatch(/Not added: run\.exe$/);
    const listed = () => app.all("#project-files .project-file-name").map((f) => f.textContent);
    expect(listed()).toHaveLength(1);
    expect(app.all("#project-files i")).toHaveLength(0);
    expect(app.all("#project-list .project-doc").map((d) => d.textContent)).toEqual(listed());
    await app.click("#project-files .project-file-remove");
    expect(listed()).toEqual([]);
    expect(app.all("#project-list .project-doc").map((d) => d.textContent).join()).toContain("None yet");
  });

  it("offers the sidebar's Add files the same kinds of file the desktop takes", async () => {
    const app = await openApp();
const input = await pickerOf(app, () => void app.run("addProjectFiles('proj-x')"));
    expect(input.accept.split(",").sort()).toEqual([...DOCUMENT_EXTENSIONS].sort());
  });

  it("shows the memory, and the project's chats in the sidebar's order", async () => {
    const brief = projectBriefPath(garden.id)!;
    mkdirSync(join(brief, ".."), { recursive: true });
    writeFileSync(brief, "Opens in May.");
    const app = await openApp(`#projects/${garden.id}`);
    expect(app.el("project-memory").textContent).toContain("Opens in May.");
    const shown = () => app.all("#project-chats .chat-item").map((c) => c.dataset.chatId);
    await app.run(`saveSidebarOrder('in:${garden.id}', ['c-new', 'c-old'])`);
    expect(shown()).toEqual(["c-new", "c-old"]);
    await app.click("#project-chats .chat-item");
    expect([app.route(), await app.run("activeChat.id")]).toEqual(["#chat", "c-new"]);
  });

  it("starts a chat in the project with what the box holds", async () => {
    const app = await openApp(`#projects/${garden.id}`);
    app.write("project-chat-input", " When do I sow? ");
    await app.click("#project-start-chat");
    expect(app.sent()).toEqual([{ text: "When do I sow?", projectId: garden.id, opts: { typedParts: ["When do I sow?"] } }]);
    expect([app.route(), app.el("project-chat-input").value]).toEqual(["#chat", ""]);
  });

  it("says so when the project is gone", async () => {
    const app = await openApp(`#projects/${garden.id}`);
    store.delete(garden.id);
    await app.changed();
    expect([app.el("project-parts").hidden, app.el("project-problem").textContent]).toEqual([true, "This project is not here any more."]);
  });
});

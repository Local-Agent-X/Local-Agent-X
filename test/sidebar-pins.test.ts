// The sidebar's pinned chats (public/js/sidebar-pins.js): one Pinned group on
// both sides, kept on the desktop, and the pins each window used to keep for
// itself handed over once. The real sidebar scripts run against the real
// /api/sidebar/order route.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { handlePreferencesRoutes } from "../src/routes/settings/preferences.js";
import type { ServerContext } from "../src/server-context.js";

const scripts = [
  "shared-escape.js", "drag-order.js", "sidebar-order.js", "sidebar-mode.js", "sidebar-pins.js", "sidebar-menus.js",
  "app-sidebar-actions.js", "app-sidebar-render.js",
].map((name) => readFileSync(join(process.cwd(), "public", "js", name), "utf-8"));

const PAGE = `
  var chats = [], projects = [], codeFolders = [], activeChat = null, pinnedChatIds = [];
  var expandedProjects = new Set(), projectLastAccessed = {}, opened = [];
  function touchProject() {}
  function chatTitleSettled(c) { return c.title || ''; }
  function chatTitleHtml(c) { return esc(c.title || ''); }
`;

type El = { click(): void; textContent: string; getAttribute(name: string): string | null; querySelectorAll(s: string): Iterable<El>; children: Iterable<El> };
type Storage = Record<string, string>;

let dataDir = "";
let saved: string | undefined;
/** The open windows, each told what the server broadcasts. */
let windows: Array<ReturnType<typeof open>> = [];
/** What the server does with a request: answers, or refuses it. */
let refuses: (body: Record<string, unknown>) => boolean = () => false;

beforeEach(() => {
  saved = process.env.LAX_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "lax-sidebar-pins-"));
  process.env.LAX_DATA_DIR = dataDir;
  windows = [];
  refuses = () => false;
});
afterEach(() => {
  if (saved === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = saved;
  rmSync(dataDir, { recursive: true, force: true });
});

async function server(method: string, body: Record<string, unknown> = {}) {
  if (refuses(body)) return { ok: false, status: 500, json: async () => ({}) };
  const res = mockResponse();
  const broadcastAll = ({ settings }: { settings: Record<string, unknown> }) => {
    for (const w of windows) w.call("applySidebarSettings", structuredClone(settings.sidebarOrder), structuredClone(settings.pinnedChats));
  };
  await handlePreferencesRoutes(method, new URL("http://127.0.0.1/api/sidebar/order"), mockJsonRequest(body), res.res, { broadcastAll } as unknown as ServerContext, "operator");
  const answer = JSON.parse(res.body);
  return { ok: res.status === 200, status: res.status, json: async () => answer };
}
const pins = async (): Promise<string[]> => (await (await server("GET")).json()).pins;

const now = Date.now();
const CHATS = [
  { id: "talk", title: "Talk", updatedAt: now },
  { id: "loose", title: "Loose session", mode: "code", updatedAt: now - 1 },
  { id: "filed", title: "Filed session", mode: "code", projectId: "f1", updatedAt: now - 2 },
  { id: "inshop", title: "Shop chat", projectId: "p1", updatedAt: now - 3 },
  { id: "other", title: "Other", updatedAt: now - 4 },
  { id: "lead", title: "Lead", startedFrom: "talk", updatedAt: now - 5 },
];

/** A window on the app, over `storage`, the browser's own localStorage. */
function open(storage: Storage = {}, side: "chat" | "code" = "chat") {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const page = window as unknown as Record<string, unknown>;
  window.document.body.innerHTML = '<div id="sidebar"><div id="project-list"></div><div id="chat-list"></div></div>';
  for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
  const alerts: string[] = [];
  const selected: string[] = [];
  page.alert = (text: string) => alerts.push(text);
  page.apiFetch = (_path: string, init: { body: string }) => server("POST", JSON.parse(init.body));
  page.apiJson = async () => (await server("GET")).json();
  window.eval(PAGE);
  for (const source of scripts) window.eval(source);
  page.selectChat = (id: string) => selected.push(id);
  page.seed = { chats: structuredClone(CHATS), side };
  window.eval(`
    chats = seed.chats; sidebarMode = seed.side; expandedProjects = new Set(['p1']);
    projects = [{ id: 'p1', name: 'Shop' }]; codeFolders = [{ id: 'f1', name: 'api', workspace: '/api' }];
    renderSidebar();
  `);
  const all = (selector: string) => [...window.document.querySelectorAll(selector)] as unknown as El[];
  const list = (name: string) => all("[data-order-list]").find((el) => el.getAttribute("data-order-list") === name);
  const ids = (name: string) => [...(list(name)?.children ?? [])].map((el) => el.getAttribute("data-order-id")).filter(Boolean);
  const self = {
    window, alerts, selected, ids, list, all,
    pinned: () => ids("pinned-chats"),
    call: (name: string, ...args: unknown[]) => (page[name] as (...a: unknown[]) => unknown)(...args),
    start: () => window.eval("startSidebarOrder()") as unknown as Promise<void>,
    storage: (): Storage => Object.fromEntries(Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i)!).map((k) => [k, window.localStorage.getItem(k)!])),
  };
  windows.push(self);
  return self;
}
const old = (...ids: string[]): Storage => ({ lax_pinned_chats: JSON.stringify(ids) });

describe("the Pinned group", () => {
  it.each(["chat", "code"] as const)("on the %s side holds chats and code sessions, the latest first, and none when nothing is pinned", async (side) => {
    const w = open({}, side);
    await w.start();
    expect(w.list("pinned-chats")).toBeUndefined();
    for (const id of ["inshop", "filed", "loose", "talk"]) await w.call("setChatPinned", id, true);
    expect(w.pinned()).toEqual(["talk", "loose", "filed", "inshop"]);
    const words = w.list("pinned-chats")!.textContent.replace(/\s+/g, " ");
    // Where each is from: nothing for an ordinary chat, Code, its folder, its project.
    expect(words).toMatch(/Talk .*Lead .*Loose session Code .*Filed session api .*Shop chat Shop /);
  });

  it("takes a chat out of the chats and a session out of No folder, and leaves one in its project or folder", async () => {
    const chat = open({}, "chat");
    const code = open({}, "code");
    await chat.start();
    await code.start();
    expect([chat.ids("chats"), code.ids("no-folder")]).toEqual([["talk", "other"], ["loose"]]);
    for (const id of ["inshop", "filed", "loose", "talk"]) await chat.call("setChatPinned", id, true);
    expect([chat.ids("chats"), chat.ids("in:p1")]).toEqual([["other"], ["inshop"]]);
    expect([code.ids("no-folder"), code.ids("in:f1")]).toEqual([[], ["filed"]]);
    for (const id of ["loose", "talk"]) await chat.call("setChatPinned", id, false);
    expect([chat.ids("chats"), code.ids("no-folder")]).toEqual([["talk", "other"], ["loose"]]);
  });

  it("has one order for both kinds, whichever side it was dragged on", async () => {
    const w = open({}, "code");
    await w.start();
    for (const id of ["talk", "loose", "filed"]) await w.call("setChatPinned", id, true);
    await server("POST", { list: "pinned-chats", ids: ["filed", "talk", "loose"], move: { id: "filed", after: null } });
    await w.start();
    expect(w.pinned()).toEqual(["filed", "talk", "loose"]);
    w.call("setSidebarMode", "chat");
    expect(w.pinned()).toEqual(["filed", "talk", "loose"]);
  });

  it("opens a row of the other kind on that kind's side", async () => {
    const w = open({}, "chat");
    await w.start();
    await w.call("setChatPinned", "loose", true);
    w.all('[data-order-list="pinned-chats"] .chat-item')[0].click();
    expect([w.selected, w.window.eval("sidebarMode")]).toEqual([["loose"], "code"]);
  });

  it("offers Pin and Unpin on a code session as on a chat", async () => {
    const w = open({}, "code");
    await w.start();
    const menu = () => w.all(".sidebar-menu [role=menuitem]").map((i) => i.textContent);
    w.all("[data-order-id=loose] .sidebar-more-btn")[0].click();
    expect(menu()[0]).toBe("Pin");
    w.all(".sidebar-menu [role=menuitem]")[0].click();
    await new Promise((r) => setTimeout(r, 0));
    expect(await pins()).toEqual(["loose"]);
    w.all("[data-order-id=loose] .sidebar-more-btn")[0].click();
    expect(menu()[0]).toBe("Unpin");
  });

  it("shows in every window what one pins, and puts it back with a word when it can't be saved", async () => {
    const [a, b] = [open(), open()];
    await a.start();
    await b.start();
    await a.call("setChatPinned", "talk", true);
    expect(b.pinned()).toEqual(["talk"]);
    refuses = () => true;
    const asked = a.call("setChatPinned", "other", true);
    expect(a.pinned()).toEqual(["talk", "other"]);
    await asked;
    expect(a.pinned()).toEqual(["talk"]);
    expect(a.alerts[0]).toContain("Couldn't pin");
  });
});

describe("the pins a window kept for itself", () => {
  it("show from the first paint, and go to the desktop once", async () => {
    const w = open(old("talk", "other"));
    expect(w.pinned()).toEqual(["talk", "other"]);
    await w.start();
    expect(await pins()).toEqual(["talk", "other"]);
    // The phone unpins one; the next start of this window does not bring it back.
    await server("POST", { pin: "talk", pinned: false });
    const again = open(w.storage());
    await again.start();
    expect([await pins(), again.pinned()]).toEqual([["other"], ["other"]]);
  });

  it("of two browsers are put together, and neither brings back what the other unpinned", async () => {
    const first = open(old("talk", "other"));
    await first.start();
    await first.call("setChatPinned", "talk", false);
    await first.call("setChatPinned", "loose", true);
    const second = open(old("talk", "other", "filed"));
    await second.start();
    expect(await pins()).toEqual(["other", "loose", "filed"]);
    expect(first.pinned()).toEqual(second.pinned());
  });

  it("written again by a window still on the old page bring back nothing, but for one it pinned since", async () => {
    const w = open(old("talk", "other"));
    await w.start();
    await w.call("setChatPinned", "talk", false);
    // The old page saves its whole list, the unpinned one still in it.
    const next = open({ ...w.storage(), ...old("talk", "other", "filed") });
    await next.start();
    expect(await pins()).toEqual(["other", "filed"]);
  });

  it("are kept when they can't be handed over, and tried again at the next start", async () => {
    refuses = (body) => "adoptPins" in body;
    const w = open(old("talk"));
    await w.start();
    await server("POST", { pin: "other", pinned: true });
    expect(w.pinned()).toEqual(["talk", "other"]);
    expect(await pins()).toEqual(["other"]);
    refuses = () => false;
    const next = open(w.storage());
    await next.start();
    expect(await pins()).toEqual(["other", "talk"]);
  });
});

// A pin's route goes through the URL fragment and is read back from it: by the
// hashchange that follows a click, by a reload, by a typed link. The browser
// percent-encodes some characters there, so the text read back is not always the
// text written. Here the real app.js runs over app.html's own markup, and each
// way in must land on the same pin: its page shown, its row lit.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const publicFile = (...path: string[]) => readFileSync(join(process.cwd(), "public", ...path), "utf-8");
const html = publicFile("app.html");
const section = html.slice(html.indexOf('<div id="pinned-section"'), html.indexOf("<!-- Personal agents:"));
const pinPage = html.match(/<div id="page-pin">[\s\S]*?<\/iframe>\s*<\/div>/)?.[0] ?? "";
const builtInPages = ["chat", "missions", "apps", "agents"].map((r) => `<div id="page-${r}"></div>`).join("");
const scripts = ["shared-escape.js", "app.js"].map((name) => publicFile("js", name));

const ORIGIN = "http://127.0.0.1";
const NAMES = [
  "My Calendar", "Café notes", "100% done", "a#b", "plain",
  "%41", "A", "what?", "a/b", "Peter's \"notes\"", "日本 📅", "100%",
];
// Half of a surrogate pair has no percent-encoding: encodeURIComponent throws.
const UNENCODABLE = ["abc\ud83d", "\udcc5abc"];
const ALL_NAMES = [...NAMES, ...UNENCODABLE];
const PINS = ALL_NAMES.map((name, i) => ({ name, url: `/apps/app-${i}/` }));

// What a browser reports for a fragment. Node's URL follows the same URL
// standard; a test does not see Chromium itself.
const asReported = (fragment: string) => new URL(`${ORIGIN}/${fragment}`).hash;

async function openApp(hash = "") {
  const window = new Window({
    url: `${ORIGIN}/${hash}`,
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      disableIframePageLoading: true,
    },
  });
  const doc = window.document;
  doc.body.innerHTML = section + builtInPages + pinPage;
  Object.assign(window as unknown as Record<string, unknown>, {
    AUTH_TOKEN: "token",
    fetch: async (path: string) => ({ ok: true, json: async () => (path === "/api/sidebar/pins" ? { pins: PINS } : {}) }),
    agentFrameTargetFor: async (url: string) => ({ src: ORIGIN + url, ownOrigin: false }),
    setTimeout: () => 0,
    setInterval: () => 0,
    renderSidebar: () => {},
    startSidebarOrder: () => {},
    checkAuth: () => {},
  });
  // The page's own order: the first navigate runs, then the pins arrive.
  for (const script of scripts) window.eval(script);
  const runtime = window as unknown as Record<string, unknown>;
  const navigate = vi.fn(runtime.navigate as (route: string) => void);
  runtime.navigate = navigate;
  window.eval("loadSidebarPins()");
  const rows = () => [...doc.querySelectorAll(".pinned-item")];
  await vi.waitFor(() => expect(rows()).toHaveLength(PINS.length));

  const frame = doc.getElementById("pin-iframe") as unknown as { src: string };
  const settle = () => new Promise((done) => setTimeout(done, 5));
  await settle();
  return {
    window,
    navigate,
    click: async (name: string) => {
      (rows()[ALL_NAMES.indexOf(name)] as unknown as { click(): void }).click();
      await settle();
    },
    hashChanges: async (to: string) => {
      window.location.hash = to;
      window.dispatchEvent(new window.Event("hashchange"));
      await settle();
    },
    clearFrame: () => { frame.src = "about:blank"; },
    lit: () => rows().filter((row) => row.classList.contains("active")).map((row) => row.getAttribute("title")),
    shownPages: () => [...doc.querySelectorAll('[id^="page-"].active')].map((page) => page.id),
    frameSrc: () => frame.src,
  };
}

type App = Awaited<ReturnType<typeof openApp>>;

function expectOpen(app: App, name: string) {
  expect(app.lit()).toEqual([name]);
  expect(app.shownPages()).toEqual(["page-pin"]);
  expect(app.frameSrc()).toBe(`${ORIGIN}/apps/app-${NAMES.indexOf(name)}/`);
}

describe("a pin opened through the URL", () => {
  it.each(NAMES)("stays open and lit after the hashchange its click causes: %s", async (name) => {
    const app = await openApp();
    await app.click(name);
    expectOpen(app, name);

    app.clearFrame();
    await app.hashChanges(asReported(app.window.location.hash));
    expectOpen(app, name);
  });

  it.each(NAMES)("is open and lit again after a reload: %s", async (name) => {
    const before = await openApp();
    await before.click(name);
    expectOpen(await openApp(asReported(before.window.location.hash)), name);
  });

  it.each([
    ["a lone high surrogate", UNENCODABLE[0]],
    ["a lone low surrogate", UNENCODABLE[1]],
  ])("opens though its name cannot be encoded: %s", async (_label, name) => {
    const app = await openApp();
    const errors: unknown[] = [];
    app.window.addEventListener("error", (event) => errors.push(event));
    await app.click(name);

    expect(errors).toEqual([]);
    expect(app.navigate.mock.calls[0]).toEqual([`pin:${name}`]);
    expect(app.navigate.mock.results.map((result) => result.type)).not.toContain("throw");
    expect(app.shownPages()).toEqual(["page-pin"]);
    expect(app.frameSrc()).toBe(`${ORIGIN}/apps/app-${ALL_NAMES.indexOf(name)}/`);

    // The hash cannot hold the name, so its row goes dark; the page stays.
    await app.hashChanges(asReported(app.window.location.hash));
    expect(app.navigate.mock.results.map((result) => result.type)).not.toContain("throw");
    expect(app.shownPages()).toEqual(["page-pin"]);
    expect(app.frameSrc()).toBe(`${ORIGIN}/apps/app-${ALL_NAMES.indexOf(name)}/`);
  });

  it.each([
    ["#pin:My%20Calendar", "My Calendar"],
    ["#pin:Caf%C3%A9%20notes", "Café notes"],
    ["#pin:a/b", "a/b"],
    ["#pin:a#b", "a#b"],
    ["#pin:plain", "plain"],
  ])("opens from a link as the browser reports it, and leaves that link alone: %s", async (hash, name) => {
    const app = await openApp();
    await app.hashChanges(hash);
    expectOpen(app, name);
    expect(app.window.location.hash).toBe(hash);
    expectOpen(await openApp(hash), name);
  });

  it.each(["#pin:nothing%20here", "#pin:%E0%A4%A", "#pin:%"])("lights nothing for a hash naming no pin: %s", async (hash) => {
    const errors: unknown[] = [];
    const app = await openApp();
    app.window.addEventListener("error", (event) => errors.push(event));
    await app.hashChanges(hash);
    expect(app.lit()).toEqual([]);
    expect(app.shownPages()).toEqual([]);
    expect(app.window.eval("currentRoute()")).toMatch(/^pin:/);
    expect(errors).toEqual([]);

    const reloaded = await openApp(hash);
    expect(reloaded.lit()).toEqual([]);
    expect(reloaded.shownPages()).toEqual([]);
  });

  it.each([
    ["#apps", "apps", "#apps"],
    ["#agents", "agents", "#agents"],
    ["#missions", "missions", "#missions"],
    ["#chat", "chat", "#chat"],
    ["#cron", "chat", "#chat"],
    ["#ap%70s", "chat", "#chat"],
    ["", "chat", "#chat"],
  ])("leaves other routes as they were: %s", async (hash, page, written) => {
    const app = await openApp();
    await app.click("My Calendar");
    await app.hashChanges(hash);
    expect(app.shownPages()).toEqual([`page-${page}`]);
    expect(app.lit()).toEqual([]);
    expect(app.window.location.hash).toBe(written);
  });
});

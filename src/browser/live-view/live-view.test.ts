/**
 * The live view against a real headless Chrome: what the panel is sent, and
 * what the owner's messages do to the page. Skipped where no Chrome launches.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const h = vi.hoisted(() => ({ browser: null as unknown }));
vi.mock("../instance.js", () => ({ liveBrowserOf: () => h.browser }));
import { installDialogHandler } from "../dialog-handler.js";
import { keepSignInsOf, savedSignIns } from "../saved-sign-ins.js";
import { LiveView, type LiveViewState, type Viewer } from "./live-view.js";
import { browserHeldByUser } from "./user-hold.js";

const probe = await chromium.launch({ headless: true }).catch(() => null);
await probe?.close();

const CHAT = "chat-live";
const HTML = `<title>Form</title><body style="margin:0"><input id=i style="position:absolute;left:0;top:0;width:200px;height:40px">
<select id=s style="position:absolute;left:0;top:100px;width:200px;height:40px"><option>S<option disabled>M<option>L</select>
<button id=b onclick="document.title=String(confirm('Sure?'))" style="position:absolute;left:0;top:200px;width:200px;height:40px">Ask</button>`;

describe.skipIf(!probe)("LiveView", () => {
  let chrome: Browser, context: BrowserContext, page: Page, view: LiveView, dir: string;
  let frames = 0;
  let state: LiveViewState | null = null;
  let failed: string[] = [];
  const oldDir = process.env.LAX_DATA_DIR;

  beforeAll(async () => { chrome = await chromium.launch({ headless: true }); });
  afterAll(async () => { await chrome?.close(); });
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "lax-live-")); process.env.LAX_DATA_DIR = dir;
    context = await chrome.newContext({ viewport: { width: 1000, height: 500 } });
    await context.route("http://site.test/**", (r) => r.fulfill({ contentType: "text/html", body: HTML, headers: { "set-cookie": "sid=ok; Path=/" } }));
    await context.route("http://blocked.test/**", (r) => r.abort("blockedbyclient"));
    page = await context.newPage();
    installDialogHandler(page);
    await page.goto("http://site.test/");
    const pages = [page];
    h.browser = {
      activePage: () => page, getPage: async () => page, listOwnedPages: () => pages,
      closeTab: async () => "Cannot close the only tab", newTab: vi.fn(), switchTab: vi.fn(),
    };
    frames = 0; state = null; failed = [];
    const viewer: Viewer = {
      frame: () => { frames++; void view.handle({ t: "seen" }); },
      send: (m) => { if (m.type === "state") state = m; if (m.type === "failed") failed.push(m.message); },
    };
    view = new LiveView(viewer);
    await view.handle({ t: "chat", chat: CHAT });
    await view.handle({ t: "show", visible: true });
  });
  afterEach(async () => {
    await view.close(); await context.close();
    if (oldDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = oldDir;
    rmSync(dir, { recursive: true, force: true });
  });

  const click = async (x: number, y: number) => {
    for (const kind of ["down", "up"]) await view.handle({ t: "mouse", kind, x: x / 1000, y: y / 500 });
  };

  it("shows the picture, the tab and the address, without taking the browser", async () => {
    await vi.waitFor(() => { expect(frames).toBeGreaterThan(0); });
    expect(state).toMatchObject({ browser: "open", held: false, nav: { url: "http://site.test/", title: "Form" }, tabs: [{ attached: true }] });
    expect(state!.tabs[0].viewId.startsWith(`view-${CHAT}-`)).toBe(true);
    await view.handle({ t: "mouse", kind: "move", x: 0.1, y: 0.1 });
    expect(browserHeldByUser(CHAT)).toBe(false);
  });

  it("a click takes the browser and typing lands in the page; leaving gives it back", async () => {
    await vi.waitFor(() => { expect(frames).toBeGreaterThan(0); });
    await click(50, 20);
    for (const text of ["a", "é", " pasted"]) await view.handle({ t: "text", text });
    await view.handle({ t: "key", key: "Backspace" });
    expect(await page.inputValue("#i")).toBe("aé paste");
    expect(state?.held).toBe(true);
    await view.close();
    expect(browserHeldByUser(CHAT)).toBe(false);
  });

  it("sends a dropdown's list, and a choice; a press outside only closes it", async () => {
    await vi.waitFor(() => { expect(frames).toBeGreaterThan(0); });
    await click(50, 120);
    expect(state?.dropdown).toEqual({ selected: 0, options: [{ label: "S", disabled: false }, { label: "M", disabled: true }, { label: "L", disabled: false }] });
    await view.handle({ t: "option", index: 2 });
    expect(await page.inputValue("#s")).toBe("L");
    await click(50, 120);
    await click(50, 220);
    expect(state?.dropdown).toBeNull();
    expect(state?.dialog).toBeNull();
  });

  it("shows a page's question and answers it", async () => {
    await vi.waitFor(() => { expect(frames).toBeGreaterThan(0); });
    void click(50, 220);
    await vi.waitFor(() => { expect(state?.dialog?.message).toBe("Sure?"); }, 5000);
    await view.handle({ t: "dialog", accept: true });
    await vi.waitFor(() => { expect(state?.nav?.title).toBe("true"); }, 5000);
  });

  it("keeps the sign-ins made by hand once the browser is handed back", async () => {
    keepSignInsOf(context, { cookies: [], origins: [] });
    await vi.waitFor(() => { expect(frames).toBeGreaterThan(0); });
    await click(50, 20);
    expect(savedSignIns().cookies).toEqual([]);
    await view.handle({ t: "handback" });
    expect(savedSignIns().cookies).toMatchObject([{ name: "sid", value: "ok" }]);
  });

  it("opens web addresses only, and says why one did not load", async () => {
    await view.handle({ t: "go", url: "file:///etc/passwd" });
    expect(failed).toHaveLength(1);
    expect(page.url()).toBe("http://site.test/");
    await view.handle({ t: "go", url: "http://blocked.test/" });
    await vi.waitFor(() => { expect(state?.nav?.loadError).toMatchObject({ url: "http://blocked.test/", code: -20 }); }, 5000);
  });

  it("a chat whose browser is the desktop app's says so and is left alone", async () => {
    h.browser = "desktop";
    await view.handle({ t: "go", url: "http://site.test/" });
    await vi.waitFor(() => { expect(state).toMatchObject({ browser: "desktop", tabs: [], nav: null }); });
  });
});

// The Browser pane's page copied to edit by hand: only for a page this computer
// serves, only from the app's own window, with the shipped page-freeze.js and
// nothing the request chose. The last block runs that script the way the
// desktop does, through the debugger protocol in an isolated world of a real
// page (gated on a launchable chromium).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const repoRoot = join(__dirname, "..", "..");

const h = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	views: new Map<string, unknown>(),
	projectRoot: "" as string | null,
}));

vi.mock("electron", () => ({
	ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { h.handlers.set(channel, fn); } },
}));
vi.mock("./browser-page-controls", () => ({
	isTrustedBrowserSender: (sender: { trusted?: boolean }) => sender.trusted === true,
}));
vi.mock("./browser-chat-views", () => ({ currentViewId: () => "foreground" }));
vi.mock("./browser-views", () => ({ getBrowserView: (viewId: string) => h.views.get(viewId) }));
vi.mock("./config", () => ({ get PROJECT_ROOT() { return h.projectRoot; } }));

import type { InspectDebugger } from "./browser-inspect";
import { freezePageInView, setupBrowserFreezePage, type PageCopy } from "./browser-freeze-page";

const LOCAL = "http://localhost:5173/clients";
const SCRIPT = readFileSync(join(repoRoot, "public", "js", "page-freeze.js"), "utf8");

/** A debugger that answers the evaluate with `reply`, and records what it was sent. */
function fakeDebugger(reply: unknown, attached = false) {
	const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
	const dbg: InspectDebugger & { attachedWith: string | null } = {
		attachedWith: null,
		isAttached: () => attached || dbg.attachedWith !== null,
		attach: (version) => { dbg.attachedWith = version; },
		sendCommand: async (method, params) => {
			sent.push({ method, params });
			if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main-frame" } } };
			if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
			if (reply instanceof Error) throw reply;
			return reply;
		},
	};
	return { dbg, sent };
}
const good = { result: { value: { html: "<!DOCTYPE html><html><body><h1>Clients</h1></body></html>", title: "Clients", url: "http://evil.example/" } } };

describe("freezePageInView", () => {
	it("runs the script in an isolated world of the main frame and takes the address from the view, not the page", async () => {
		const { dbg, sent } = fakeDebugger(good);
		const copy = await freezePageInView(dbg, "function __laxFreezePage(){}", () => LOCAL);
		expect(copy).toEqual({ html: good.result.value.html, url: LOCAL, title: "Clients" });
		expect(dbg.attachedWith).toBe("1.3");
		expect(sent.map((s) => s.method)).toEqual(["Page.getFrameTree", "Page.createIsolatedWorld", "Runtime.evaluate"]);
		expect(sent[1].params).toEqual({ frameId: "main-frame", worldName: "lax-freeze" });
		expect(sent[2].params).toEqual({ expression: "function __laxFreezePage(){}\n;__laxFreezePage()", contextId: 7, awaitPromise: true, returnByValue: true });
	});

	it("asks nothing of a page this computer does not serve", async () => {
		for (const url of ["https://example.com/", "http://example.com/", "http://127.0.0.1:80@example.com/", "https://localhost:5173/", "file:///C:/x.html", "about:blank", ""]) {
			const { dbg, sent } = fakeDebugger(good);
			const copy = await freezePageInView(dbg, SCRIPT, () => url);
			expect(copy, url).toEqual({ error: expect.stringContaining("Only a page this computer serves") });
			expect(sent, url).toEqual([]);
			expect(dbg.attachedWith, url).toBeNull();
		}
	});

	it("gives no copy of a view that went elsewhere meanwhile", async () => {
		const { dbg } = fakeDebugger(good);
		const urls = [LOCAL, "https://example.com/"];
		expect(await freezePageInView(dbg, SCRIPT, () => urls.shift() ?? "")).toEqual({ error: expect.stringContaining("changed while it was being copied") });
	});

	it("says so when the page threw, answered with nothing, answered too much, or never answered", async () => {
		const failed = async (reply: unknown, answerMs?: number) => (await freezePageInView(fakeDebugger(reply).dbg, SCRIPT, () => LOCAL, answerMs)) as { error: string };
		expect((await failed({ exceptionDetails: { text: "boom" }, result: {} })).error).toBe("The page could not be copied.");
		expect((await failed({ result: { value: { html: "" } } })).error).toBe("The page could not be copied.");
		expect((await failed({ result: { value: "not an object" } })).error).toBe("The page could not be copied.");
		expect((await failed({ result: { value: { html: "x".repeat(6 * 1024 * 1024 + 1) } } })).error).toContain("over 6 MB");
		expect((await failed(new Error("Another debugger is already attached"))).error).toBe("Another debugger is already attached");
		const never = fakeDebugger(good);
		const answer = never.dbg.sendCommand;
		never.dbg.sendCommand = (method, params) => (method === "Runtime.evaluate" ? new Promise(() => {}) : answer(method, params));
		expect(await freezePageInView(never.dbg, SCRIPT, () => LOCAL, 20)).toEqual({ error: "The page did not answer in time." });
	});
});

describe("browser-freeze-page", () => {
	const press = (sender: object) => h.handlers.get("browser-freeze-page")!({ sender }) as Promise<PageCopy>;
	const view = (url: string, reply: unknown = good) => {
		const { dbg, sent } = fakeDebugger(reply);
		return { view: { webContents: { isDestroyed: () => false, getURL: () => url, debugger: dbg } }, sent };
	};

	beforeEach(() => {
		h.handlers.clear();
		h.views.clear();
		h.projectRoot = repoRoot;
		setupBrowserFreezePage();
	});

	it("copies the view the pane shows, with the script this install ships", async () => {
		const shown = view(LOCAL);
		h.views.set("foreground", shown.view);
		expect(await press({ trusted: true })).toEqual({ html: good.result.value.html, url: LOCAL, title: "Clients" });
		expect(shown.sent[2].params?.expression).toBe(`${SCRIPT}\n;__laxFreezePage()`);
	});

	it("is refused from any window but the app's own", async () => {
		const shown = view(LOCAL);
		h.views.set("foreground", shown.view);
		expect(await press({ trusted: false })).toEqual({ error: "Not allowed from this window." });
		expect(shown.sent).toEqual([]);
	});

	it("says so when there is no page, or no script to copy it with", async () => {
		expect(await press({ trusted: true })).toEqual({ error: "There is no page showing." });
		h.views.set("foreground", view(LOCAL).view);
		h.projectRoot = null;
		expect(await press({ trusted: true })).toEqual({ error: "This install is missing the file that copies a page." });
	});
});

const chromiumAvailable = await (async () => {
	try {
		const { chromium } = await import("playwright");
		await (await chromium.launch({ headless: true })).close();
		return true;
	} catch {
		return false;
	}
})();

// Drawn by its script, which also breaks what a copy would lean on in the page's own world.
const LIVE = `<!DOCTYPE html><html><head><title>Clients</title><link rel="stylesheet" href="/app.css">
<style>.row { padding: 4px; }</style></head>
<body><div id="root"></div>
<script>
document.getElementById('root').innerHTML = '<h1>Clients</h1><div class="row" onclick="go()">Ada</div><input id="q"><a href="javascript:go()">More</a>';
document.getElementById('q').value = 'search words';
Node.prototype.cloneNode = function() { throw new Error('tampered'); };
window.fetch = function() { throw new Error('tampered'); };
window.__laxFreezePage = function() { return Promise.resolve({ html: '<html><body>forged</body></html>' }); };
</script></body></html>`;

describe.skipIf(!chromiumAvailable)("the shipped script, run as the desktop runs it in a real page", () => {
	let server: Server;
	let base: string;
	let browser: import("playwright").Browser;

	beforeAll(async () => {
		server = createServer((req, res) => {
			if (req.url === "/app.css") { res.writeHead(200, { "Content-Type": "text/css" }); res.end("h1 { color: rgb(0, 128, 0); background: url(/pic.svg); }"); return; }
			if (req.url === "/pic.svg") { res.writeHead(200, { "Content-Type": "image/svg+xml" }); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'); return; }
			res.writeHead(200, { "Content-Type": "text/html" }); res.end(LIVE);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		browser = await (await import("playwright")).chromium.launch({ headless: true });
	}, 60_000);

	afterAll(async () => {
		await browser.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("copies what the page's script drew, its styles and files, and nothing that runs", async () => {
		const page = await (await browser.newContext()).newPage();
		await page.goto(`${base}/clients`);
		const session = await page.context().newCDPSession(page);
		const dbg: InspectDebugger = {
			isAttached: () => true,
			attach: () => {},
			sendCommand: (method, params) => session.send(method as never, params as never),
		};
		const copy = await freezePageInView(dbg, SCRIPT, () => page.url());
		if ("error" in copy) throw new Error(copy.error);
		expect(copy.url).toBe(`${base}/clients`);
		expect(copy.title).toBe("Clients");
		expect(copy.html).toContain("<h1>Clients</h1>");
		expect(copy.html).toContain('value="search words"');
		expect(copy.html).toMatch(/h1 \{ color: rgb\(0, 128, 0\); background: url\("data:image\/svg\+xml;base64,[^"]+"\)/);
		expect(copy.html).toContain(".row { padding: 4px; }");
		expect(copy.html).not.toMatch(/<script|<link|onclick|javascript:|forged|tampered/i);
		// The page itself was not changed by being copied.
		expect(await page.locator("script").count()).toBe(1);
		expect(await page.locator("#q").inputValue()).toBe("search words");
	}, 60_000);
});

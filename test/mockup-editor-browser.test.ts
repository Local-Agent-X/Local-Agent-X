// A mockup edited by hand, end to end in a real browser: the tool opens it, the
// real Preview tab (app.html's markup, preview-tab.js, apps-ide-picker.js,
// mockup-editor.js) shows it from its own origin, a mouse and a keyboard edit
// it, and Save and send writes the file and hands the chat its message. The
// servers are the real ones on spare ports, the workspace a temporary one.
//
// Gated on a launchable chromium, like the smoke-gate browser tests.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, FrameLocator, Page } from "playwright";

const seam = vi.hoisted(() => ({ workspace: "" }));
vi.mock("../src/config.js", async (original) => ({ ...(await original<typeof import("../src/config.js")>()), workspaceRoot: () => seam.workspace }));

import { routeUiAgentPaths, startAgentOrigin } from "../src/server/agent-origin.js";
import { deriveAppChatCapability, deriveConnectorCapability } from "../src/server/app-connector-auth.js";
import { handleAppRoutes } from "../src/routes/apps.js";
import { openMockupEditor } from "../src/tools/app-tools/mockup-editor-tool.js";
import { listAppSnapshots } from "../src/tools/app-tools/snapshots.js";
import type { ServerContext } from "../src/server-context.js";
import type { LAXConfig, ServerEvent } from "../src/types.js";

const chromiumAvailable = await (async () => {
	try {
		const { chromium } = await import("playwright");
		await (await chromium.launch({ headless: true })).close();
		return true;
	} catch {
		return false;
	}
})();

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const OP_TOKEN = "op-token-mockup-" + "0123456789abcdef";
const APP = `mockup-${process.pid}-${Date.now()}`;

const MOCKUP = `<!DOCTYPE html>
<html lang="en">
<head>
<title>Recipe box</title>
<style>
body { margin: 0; font: 16px sans-serif; }
header { padding: 10px; } nav { display: flex; gap: 10px; }
.card { width: 200px; height: 60px; margin: 10px; background: #ddd; }
#badge { position: absolute; left: 400px; top: 200px; width: 40px; height: 40px; background: red; }
</style>
</head>
<body>
<header><h1>My recipes</h1><nav><button class="tab">All</button><button class="tab">New</button><button class="tab">Old</button></nav></header>
<main><div class="card">Soup</div><div class="card">Bread</div><div class="card">Cake</div></main>
<div id="badge">3</div>
</body>
</html>`;

let root: string;
let agentServer: Server;
let uiServer: Server;
let uiBase: string;
let browser: Browser;
const broadcasts: unknown[] = [];

/** The shell as far as the Preview tab needs it: app.html's panel and its real scripts. */
function shellPage(): string {
	const app = readFileSync(join(publicDir, "app.html"), "utf8");
	const panel = app.slice(app.indexOf('<div id="preview-tab-body"'), app.indexOf("<!-- Inbox tab"));
	const scripts = ["shared-escape.js", "shared-md.js", "apps-ide-tools-files.js", "preview-tab.js", "apps-ide-picker.js", "mockup-editor.js"];
	return `<!doctype html><html><head><title>shell</title><link rel="stylesheet" href="/css/app.css">
<style>html,body{height:100%;margin:0;overflow:hidden}#agent-feeds{display:flex;flex-direction:column;width:1000px;height:760px}#preview-tab-body{display:flex;flex-direction:column;flex:1;min-height:0}</style></head>
<body><textarea id="msg-input" style="display:none"></textarea><div id="agent-feeds">${panel}</div>
<script>
var API = '', AUTH_TOKEN = ${JSON.stringify(OP_TOKEN)};
localStorage.setItem('lax_token', AUTH_TOKEN);
var activeChat = { id: 'chat-1', title: 'Recipes' }, agentFeedsOpen = true, sidePanelTab = 'agents';
var sent = [];
window.tellAgent = (text) => sent.push(text);
function toggleAgentFeeds() { agentFeedsOpen = !agentFeedsOpen; }
function switchSidePanelTab(tab) { sidePanelTab = tab; document.getElementById('preview-tab-body').style.display = tab === 'preview' ? '' : 'none'; laxPreviewTab.rememberTab(tab); if (tab === 'preview') laxPreviewTab.onTabShown(); }
</script>
${scripts.map((s) => `<script src="/js/${s}"></script>`).join("\n")}
</body></html>`;
}

beforeAll(async () => {
	if (!chromiumAvailable) return;
	root = mkdtempSync(join(tmpdir(), "mockup-browser-"));
	seam.workspace = join(root, "workspace");
	mkdirSync(join(seam.workspace, "apps", APP), { recursive: true });
	const config = { authToken: OP_TOKEN, workspace: seam.workspace } as LAXConfig;
	const ctx = { config, appRegistry: { get: () => undefined }, broadcastAll: (m: unknown) => broadcasts.push(m) } as unknown as ServerContext;
	agentServer = await startAgentOrigin({ config, publicDir, getCtx: () => ctx, appPortsFile: join(root, "app-origin-ports.json") });
	const shell = shellPage();
	const types: Record<string, string> = { js: "application/javascript", css: "text/css" };
	uiServer = createServer(async (req, res) => {
		const url = new URL(req.url || "/", "http://127.0.0.1");
		if (url.pathname === "/") { res.writeHead(200, { "Content-Type": "text/html" }); res.end(shell); return; }
		if (/^\/(js|css)\//.test(url.pathname)) {
			res.writeHead(200, { "Content-Type": types[url.pathname.split(".").pop()!] ?? "application/octet-stream" });
			res.end(readFileSync(join(publicDir, url.pathname)));
			return;
		}
		if (await routeUiAgentPaths(req.method || "GET", url, req, res, config, "operator")) return;
		if (await handleAppRoutes(req.method || "GET", url, req, res, ctx, "operator")) return;
		res.writeHead(404); res.end();
	});
	await new Promise<void>((resolve) => uiServer.listen(0, "127.0.0.1", resolve));
	config.port = (uiServer.address() as AddressInfo).port; // the frame bridge addresses the UI by this port
	uiBase = `http://127.0.0.1:${config.port}`;
	const { chromium } = await import("playwright");
	browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
	if (!chromiumAvailable) return;
	await browser.close();
	for (const server of [agentServer, uiServer]) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	rmSync(root, { recursive: true, force: true });
});

const indexFile = () => join(seam.workspace, "apps", APP, "index.html");

/** The shell with the mockup open for editing, as the tool's own event opens it. */
async function openForEditing(): Promise<{ page: Page; mock: FrameLocator }> {
	writeFileSync(indexFile(), MOCKUP);
	const events: ServerEvent[] = [];
	const result = await openMockupEditor.execute({ app: APP, message: "Here is a first look.", _sessionId: "chat-1", _toolCallId: `call-${Math.random()}`, _onEvent: (e: ServerEvent) => events.push(e) });
	expect(result.isError, result.content).toBeFalsy();
	const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
	await page.goto(`${uiBase}/`);
	await page.evaluate((event) => {
		(window as unknown as { laxMockupEditor: { requested(chat: string, e: unknown): void } }).laxMockupEditor.requested("chat-1", event);
	}, events[0]);
	await page.locator("#mockup-bar").waitFor({ state: "visible" });
	const mock = page.frameLocator("#preview-tab-frame");
	await mock.locator("lax-mockup-overlay").waitFor({ state: "attached" });
	return { page, mock };
}

const texts = (mock: FrameLocator, selector: string) => mock.locator(selector).allTextContents();
const count = (page: Page) => page.locator("#mockup-count");
const sent = (page: Page) => page.evaluate(() => (window as unknown as { sent: string[] }).sent);

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
	await page.mouse.move(from.x, from.y);
	await page.mouse.down();
	await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
	await page.mouse.move(to.x, to.y, { steps: 4 });
	await page.mouse.up();
}
/** A point inside an element, in the shell's pixels: `fx`, `fy` from 0 to 1. */
async function at(mock: FrameLocator, selector: string, nth = 0, fx = 0.5, fy = 0.5) {
	const box = (await mock.locator(selector).nth(nth).boundingBox())!;
	return { x: box.x + box.width * fx, y: box.y + box.height * fy };
}

describe.skipIf(!chromiumAvailable)("a mockup edited by hand in a real browser", () => {
	it("moves, resizes, retypes, deletes and notes, then saves a clean page and sends the edits", async () => {
		const { page, mock } = await openForEditing();
		const served = await mock.locator("html").innerHTML();
		// A mockup is handed no capability: only the frame bridge is in it.
		expect(served).toContain("__laxInstallIdeFrameBridge");
		expect(served).not.toContain(deriveConnectorCapability(OP_TOKEN));
		expect(served).not.toContain(deriveAppChatCapability(OP_TOKEN, APP));

		// Drag the first card below the second.
		await drag(page, await at(mock, ".card", 0), await at(mock, ".card", 1, 0.5, 0.8));
		await expect.poll(() => texts(mock, ".card")).toEqual(["Bread", "Soup", "Cake"]);
		// The dragged card stays selected (the page is drawn at 1280px in a 1000px pane); pull its corner.
		const corner = await at(mock, ".card", 1, 1, 1);
		await drag(page, corner, { x: corner.x + 40, y: corner.y + 20 });
		// The badge is placed by hand, so it moves freely.
		await drag(page, await at(mock, "#badge"), await at(mock, "#badge", 0, 1.5, 1.5));
		await expect.poll(async () => mock.locator("#badge").getAttribute("style")).toMatch(/left: \d+px; top: \d+px/);
		// Retype a heading.
		const heading = await at(mock, "h1", 0, 0.05);
		await page.mouse.dblclick(heading.x, heading.y);
		await page.keyboard.type("Family recipes");
		await page.keyboard.press("Enter");
		await expect.poll(() => texts(mock, "h1")).toEqual(["Family recipes"]);
		// Delete a button that shares its class with two others.
		const old = await at(mock, ".tab", 2);
		await page.mouse.click(old.x, old.y);
		await page.keyboard.press("Delete");
		await expect.poll(() => texts(mock, ".tab")).toEqual(["All", "New"]);
		await expect.poll(() => count(page).textContent()).toBe("5 edits");

		// Undo and redo from the bar.
		await page.locator("#mockup-undo").click();
		await expect.poll(() => texts(mock, ".tab")).toEqual(["All", "New", "Old"]);
		await page.locator("#mockup-redo").click();
		await expect.poll(() => texts(mock, ".tab")).toEqual(["All", "New"]);

		// Phone width: the page itself is 390 wide.
		await page.locator("#mockup-view-phone").click();
		await expect.poll(() => mock.locator("html").evaluate((el) => el.ownerDocument.defaultView!.innerWidth)).toBe(390);
		// Pin a note.
		const bread = await at(mock, ".card", 0);
		await page.mouse.click(bread.x, bread.y);
		await expect.poll(() => page.locator("#mockup-selected").textContent()).toContain("Bread");
		await page.locator("#mockup-note").fill("make these feel like index cards");
		await page.locator("#mockup-pin").click();
		await expect.poll(() => count(page).textContent()).toBe("6 edits");

		await page.locator("#mockup-save").click();
		await expect.poll(() => sent(page).then((s) => s.length), { timeout: 15_000 }).toBe(1);
		const [message] = await sent(page);
		expect(message).toContain("5 edits, last seen at phone size, 390x844px");
		expect(message).toContain("1. make these feel like index cards");
		expect(message).toMatch(/moved `[^`]+` \("Soup"\): place 1 of 3 in `main` → place 2 of 3 in `main`/);
		expect(message).toMatch(/resized `[^`]+` \("Soup"\): 200x60px → 25[01]x8[56]px; wrote width: \d+px; height: \d+px/);
		expect(message).toMatch(/shifted `#badge` \("3"\): x 400, y 200 → x \d+, y \d+; wrote left: \d+px; top: \d+px/);
		expect(message).toContain('retyped `h1`: "My recipes" → "Family recipes"');
		expect(message).toMatch(/deleted `[^`]+` \("Old"\)/);

		const saved = readFileSync(indexFile(), "utf8");
		expect(saved).toContain("Family recipes");
		expect(saved.indexOf("Bread")).toBeLessThan(saved.indexOf("Soup"));
		expect(saved).toContain('name="lax-mockup"');
		expect(saved).not.toMatch(/<script|lax-mockup-overlay|contenteditable|outline/i);
		for (const token of [OP_TOKEN, deriveConnectorCapability(OP_TOKEN), deriveAppChatCapability(OP_TOKEN, APP)]) {
			expect(saved + message).not.toContain(token);
		}
		expect(listAppSnapshots(APP)[0].files).toEqual(["index.html"]);
		expect(broadcasts).toContainEqual({ type: "settings_changed", settings: { apps: true } });
		// Editing is over, and the saved page is shown.
		await expect.poll(() => page.locator("#mockup-bar").isVisible()).toBe(false);
		await expect.poll(() => texts(mock, "h1")).toEqual(["Family recipes"]);

		// Each selector the agent got for an element that is still there names it alone, in the saved file.
		const check = await (await browser.newContext({ javaScriptEnabled: true })).newPage();
		await check.setContent(saved);
		const soup = /moved `([^`]+)`[^\n]*?(?:in the saved page it is `([^`]+)`)/.exec(message)!;
		expect(await check.locator(soup[2] ?? soup[1]).allTextContents()).toEqual(["Soup"]);
	}, 90_000);

	it("keeps unsaved edits through a file change and a trip to another chat", async () => {
		const { page, mock } = await openForEditing();
		const cake = await at(mock, ".card", 2);
		await page.mouse.click(cake.x, cake.y);
		await page.keyboard.press("Delete");
		await expect.poll(() => count(page).textContent()).toBe("1 edit");
		await page.evaluate(() => { const w = window as unknown as { activeChat: unknown; laxPreviewTab: { onChatChanged(): void } }; w.activeChat = { id: "chat-2" }; w.laxPreviewTab.onChatChanged(); });
		expect(await page.locator("#mockup-bar").isVisible()).toBe(false);
		await page.evaluate(() => { const w = window as unknown as { activeChat: unknown; agentFeedsOpen: boolean; laxPreviewTab: { onChatChanged(): void; onTabShown(): void } }; w.activeChat = { id: "chat-1" }; w.laxPreviewTab.onChatChanged(); w.laxPreviewTab.onTabShown(); });
		await expect.poll(() => page.locator("#mockup-bar").isVisible()).toBe(true);
		expect(await texts(mock, ".card")).toEqual(["Soup", "Bread"]);

		// The agent rewrites the page meanwhile: saving over it asks first.
		writeFileSync(indexFile(), readFileSync(indexFile(), "utf8").replace("Bread", "Rolls"));
		const asked: string[] = [];
		page.on("dialog", (d) => { asked.push(d.message()); void d.dismiss(); });
		await page.locator("#mockup-save").click();
		await expect.poll(() => page.locator("#mockup-status").textContent()).toContain("changed on disk");
		expect(asked[0]).toContain("changed this page while you were editing");
		expect(readFileSync(indexFile(), "utf8")).toContain("Rolls");
		expect(await sent(page)).toEqual([]);
	}, 60_000);
});

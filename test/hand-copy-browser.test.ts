// An app that already exists, edited by hand, end to end in a real browser: the
// real Preview tab shows an app whose page is drawn by its script, Edit by hand
// copies it as it looks (public/js/page-freeze.js in the page, page-copy.js in
// the shell), the copy opens in the mockup editor, and Save and send hands the
// chat a message that sends the edits to the app's real source. The servers are
// the real ones on spare ports, the workspace a temporary one.
//
// Gated on a launchable chromium, like the smoke-gate browser tests.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";

const seam = vi.hoisted(() => ({ workspace: "" }));
vi.mock("../src/config.js", async (original) => ({ ...(await original<typeof import("../src/config.js")>()), workspaceRoot: () => seam.workspace }));

import { handCopyAppId, handCopySourceOf } from "../src/app-runtime/hand-copy.js";
import { holdsScripts } from "../src/app-runtime/mockup-document.js";
import { routeUiAgentPaths, startAgentOrigin } from "../src/server/agent-origin.js";
import { deriveAppChatCapability, deriveConnectorCapability } from "../src/server/app-connector-auth.js";
import { handleAppRoutes } from "../src/routes/apps.js";
import type { ServerContext } from "../src/server-context.js";
import type { LAXConfig } from "../src/types.js";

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
const OP_TOKEN = "op-token-handcopy-" + "0123456789abcdef";
const APP = `scores-${process.pid}-${Date.now()}`;
const COPY = handCopyAppId({ kind: "app", app: APP });
const CHAT = `ide-${APP}`;
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

// Everything on screen is drawn by the script, as a built app's is.
const LIVE = `<!DOCTYPE html>
<html lang="en">
<head>
<title>Scores</title>
<link rel="stylesheet" href="style.css">
<style>body { margin: 0; font: 16px sans-serif; } .row { width: 300px; height: 40px; margin: 8px; }</style>
</head>
<body>
<div id="root"></div>
<script>
window.pressed = 0;
document.getElementById('root').innerHTML =
  '<h1>Scores</h1><img id="logo" src="pic.png" width="20" height="20">' +
  '<div class="row">Ada 12</div><div class="row">Lin 9</div>' +
  '<input id="who" value=""><button id="add" onclick="window.pressed++">Add</button>' +
  '<iframe id="inner" src="about:blank" width="120" height="50"></iframe>';
</script>
</body>
</html>`;

let root: string;
let agentServer: Server;
let uiServer: Server;
let uiBase: string;
let browser: Browser;

/** The shell as far as the Preview tab needs it: app.html's panel and its real scripts. */
function shellPage(): string {
	const app = readFileSync(join(publicDir, "app.html"), "utf8");
	const panel = app.slice(app.indexOf('<div id="preview-tab-body"'), app.indexOf("<!-- Inbox tab"));
	const scripts = ["shared-escape.js", "shared-md.js", "apps-ide-tools-files.js", "preview-tab.js", "apps-ide-picker.js", "mockup-editor.js", "page-copy.js"];
	return `<!doctype html><html><head><title>shell</title><link rel="stylesheet" href="/css/app.css">
<style>html,body{height:100%;margin:0;overflow:hidden}#agent-feeds{display:flex;flex-direction:column;width:1000px;height:760px}#preview-tab-body{display:flex;flex-direction:column;flex:1;min-height:0}</style></head>
<body><textarea id="msg-input" style="display:none"></textarea><div id="agent-feeds">${panel}</div>
<script>
var API = '', AUTH_TOKEN = ${JSON.stringify(OP_TOKEN)};
localStorage.setItem('lax_token', AUTH_TOKEN);
var activeChat = { id: ${JSON.stringify(CHAT)}, title: 'Scores' }, agentFeedsOpen = true, sidePanelTab = 'agents';
var sent = [];
window.tellAgent = (text) => sent.push(text);
function chatModeOf() { return 'code'; }
function toggleAgentFeeds() { agentFeedsOpen = !agentFeedsOpen; }
function switchSidePanelTab(tab) { sidePanelTab = tab; document.getElementById('preview-tab-body').style.display = tab === 'preview' ? '' : 'none'; laxPreviewTab.rememberTab(tab); if (tab === 'preview') laxPreviewTab.onTabShown(); }
</script>
${scripts.map((s) => `<script src="/js/${s}"></script>`).join("\n")}
</body></html>`;
}

beforeAll(async () => {
	if (!chromiumAvailable) return;
	root = mkdtempSync(join(tmpdir(), "hand-copy-browser-"));
	seam.workspace = join(root, "workspace");
	const appDir = join(seam.workspace, "apps", APP);
	mkdirSync(appDir, { recursive: true });
	writeFileSync(join(appDir, "index.html"), LIVE);
	writeFileSync(join(appDir, "style.css"), "h1 { color: rgb(0, 128, 0); }\n@media (max-width: 500px) { h1 { color: rgb(128, 0, 0); } }\n");
	writeFileSync(join(appDir, "pic.png"), PIXEL);
	const config = { authToken: OP_TOKEN, workspace: seam.workspace } as LAXConfig;
	const ctx = { config, appRegistry: { get: () => undefined }, broadcastAll: () => {} } as unknown as ServerContext;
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

const fileOf = (app: string) => join(seam.workspace, "apps", app, "index.html");
const sent = (page: Page) => page.evaluate(() => (window as unknown as { sent: string[] }).sent);
const frameUrl = (page: Page) => page.locator("#preview-tab-frame").getAttribute("src");

describe.skipIf(!chromiumAvailable)("an app that already exists, edited by hand in a real browser", () => {
	it("copies the page as it looks, edits the copy, and sends the edits for the real source", async () => {
		const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
		await page.goto(`${uiBase}/`);
		await page.evaluate(() => (window as unknown as { switchSidePanelTab(tab: string): void }).switchSidePanelTab("preview"));
		const shown = page.frameLocator("#preview-tab-frame");
		await expect.poll(() => shown.locator("h1").allTextContents()).toEqual(["Scores"]);
		await shown.locator("#who").fill("Ada");
		const liveBefore = readFileSync(fileOf(APP), "utf8");

		// The button is offered for an app that is no mockup, and copies it.
		await page.locator("#mockup-edit-btn").click();
		await page.locator("#mockup-bar").waitFor({ state: "visible" });
		expect(await frameUrl(page)).toContain(`/apps/${COPY}/`);
		await shown.locator("lax-mockup-overlay").waitFor({ state: "attached" });

		// The copy looks like the page did: what the script drew, the stylesheet's
		// rule, the picture, and what was typed.
		expect(await shown.locator("h1").allTextContents()).toEqual(["Scores"]);
		expect(await shown.locator("h1").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(0, 128, 0)");
		expect(await shown.locator("#logo").evaluate((el: HTMLImageElement) => [el.src.slice(0, 14), el.naturalWidth])).toEqual(["data:image/png", 1]);
		expect(await shown.locator("#who").inputValue()).toBe("Ada");
		// Nothing of the app's runs in it: its script and frame are gone, its handler is not there to run.
		expect(await shown.locator("script:not([nonce]), iframe, [onclick]").count()).toBe(0);
		expect(await shown.locator('[data-lax-left-out="iframe"]').evaluate((el) => [el.clientWidth > 100, el.clientHeight > 40])).toEqual([true, true]);
		// It still answers to the window's width.
		await page.locator("#mockup-view-phone").click();
		await expect.poll(() => shown.locator("h1").evaluate((el) => getComputedStyle(el).color)).toBe("rgb(128, 0, 0)");
		await page.locator("#mockup-view-desktop").click();

		// Retype the heading and delete a row.
		const h1 = (await shown.locator("h1").boundingBox())!;
		await page.mouse.dblclick(h1.x + 6, h1.y + h1.height / 2);
		await page.keyboard.type("Totals");
		await page.keyboard.press("Enter");
		await expect.poll(() => shown.locator("h1").allTextContents()).toEqual(["Totals"]);
		const row = (await shown.locator(".row").nth(1).boundingBox())!;
		await page.mouse.click(row.x + row.width / 2, row.y + row.height / 2);
		await page.keyboard.press("Delete");
		await expect.poll(() => page.locator("#mockup-count").textContent()).toBe("2 edits");

		await page.locator("#mockup-save").click();
		await expect.poll(() => sent(page).then((s) => s.length), { timeout: 15_000 }).toBe(1);
		const [message] = await sent(page);
		expect(message).toContain(`I edited a copy of the app "${APP}" (workspace/apps/${APP}) by hand and pressed Save and send: 2 edits`);
		expect(message).toContain("Make these edits in its real source");
		expect(message).toContain(`The copy is saved at workspace/apps/${COPY}/index.html`);
		expect(message).toContain('retyped `h1`: "Scores" → "Totals"');
		expect(message).toMatch(/deleted `[^`]+` \("Lin 9"\)/);

		// The app is as it was; the copy holds the edits and nothing that runs.
		expect(readFileSync(fileOf(APP), "utf8")).toBe(liveBefore);
		const saved = readFileSync(fileOf(COPY), "utf8");
		expect(saved).toContain("Totals");
		expect(saved).not.toContain("Lin 9");
		expect(handCopySourceOf(saved)).toEqual({ kind: "app", app: APP });
		expect(holdsScripts(saved)).toBe(false);
		expect(saved).not.toMatch(/onclick|<iframe|<link|lax-mockup-overlay|contenteditable/i);
		for (const token of [OP_TOKEN, deriveConnectorCapability(OP_TOKEN), deriveAppChatCapability(OP_TOKEN, APP)]) {
			expect(saved + message).not.toContain(token);
		}

		// Editing is over, and the chat's own app is back, running.
		await expect.poll(() => page.locator("#mockup-bar").isVisible()).toBe(false);
		await expect.poll(() => frameUrl(page)).toContain(`/apps/${APP}/`);
		await expect.poll(() => shown.locator("h1").allTextContents()).toEqual(["Scores"]);
	}, 90_000);

	it("goes back to the app, unchanged, when the copy is discarded", async () => {
		const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
		await page.goto(`${uiBase}/`);
		await page.evaluate(() => (window as unknown as { switchSidePanelTab(tab: string): void }).switchSidePanelTab("preview"));
		const shown = page.frameLocator("#preview-tab-frame");
		await expect.poll(() => shown.locator("h1").allTextContents()).toEqual(["Scores"]);
		await page.locator("#mockup-edit-btn").click();
		await page.locator("#mockup-bar").waitFor({ state: "visible" });
		await page.locator("#mockup-discard").click();
		await expect.poll(() => page.locator("#mockup-bar").isVisible()).toBe(false);
		await expect.poll(() => frameUrl(page)).toContain(`/apps/${APP}/`);
		expect(await sent(page)).toEqual([]);
	}, 60_000);
});

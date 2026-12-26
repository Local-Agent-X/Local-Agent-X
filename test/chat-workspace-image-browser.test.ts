// A picture from the workspace that a chat reply embeds, drawn in a real
// browser under the policy the real page is served with.
//
// Live 2026-12-25: a reply with ![x](workspace/photo-private/original.png)
// drew a broken image. md() asks this origin's /files/ for it, which answers
// with a redirect to the files origin (agent-origin.ts), and the page's policy
// let pictures in from its own origin only, so the browser refused the picture
// where the redirect landed. Each piece was right by its own test; only a
// browser holding the page's policy sees them together.
//
// A stand-in page on the UI origin, served by the real servePublicAsset (so
// with the real header), runs the real shared-md.js against the real servers:
// routeUiAgentPaths on the UI side, startAgentOrigin on the other.
//
// Gated on a launchable chromium, like the other browser tests.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentOrigin, routeUiAgentPaths, startAgentOrigin } from "../src/server/agent-origin.js";
import { servePublicAsset } from "../src/server/static-assets.js";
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

const realPublic = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const OP_TOKEN = "op-token-image-" + "0123456789abcdef";
// A 1x1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const SVG = "<svg xmlns='http://www.w3.org/2000/svg' width='8' height='8'><rect width='8' height='8' fill='red'/></svg>";

const SHELL = `<!doctype html><html><head><title>shell</title></head><body>
<script>var AUTH_TOKEN = ${JSON.stringify(OP_TOKEN)};
window.__refused = []; document.addEventListener('securitypolicyviolation', (e) => window.__refused.push(e.effectiveDirective));
// Draws a reply as the chat does and answers once its picture has loaded or failed.
window.__draw = async (reply) => {
  await laxAgentReady;
  const host = document.createElement('div');
  host.innerHTML = md(reply);
  const img = host.querySelector('img');
  const link = host.querySelector('a.web-picture');
  if (!img) { document.body.appendChild(host); return { drawn: false, src: '', link: link && link.getAttribute('href'), refused: window.__refused.splice(0) }; }
  const settled = new Promise((resolve) => { img.addEventListener('load', resolve); img.addEventListener('error', resolve); });
  document.body.appendChild(host);
  await settled;
  return { drawn: img.naturalWidth > 0, src: img.getAttribute('src'), link: null, refused: window.__refused.splice(0) };
};
// What the page's policy does with a picture markup names outright, should anything ever write one.
window.__picture = async (src) => {
  const img = document.createElement('img');
  const settled = new Promise((resolve) => { img.addEventListener('load', resolve); img.addEventListener('error', resolve); });
  img.src = src;
  document.body.appendChild(img);
  await settled;
  return { drawn: img.naturalWidth > 0, src, link: null, refused: window.__refused.splice(0) };
};</script>
<script src="/js/shared-escape.js"></script><script src="/js/shared-md.js"></script></body></html>`;

let root: string;
let agentServer: Server;
let uiServer: Server;
let otherProgram: Server;
let otherProgramAsked = 0;
let uiBase: string;

const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

beforeAll(async () => {
	if (!chromiumAvailable) return;
	root = mkdtempSync(join(tmpdir(), "chat-workspace-image-"));
	const workspace = join(root, "workspace");
	mkdirSync(join(workspace, "photo-private"), { recursive: true });
	writeFileSync(join(workspace, "photo-private", "original.png"), PNG);
	writeFileSync(join(workspace, "photo-private", "chart.svg"), SVG);
	const publicDir = join(root, "public");
	mkdirSync(join(publicDir, "js"), { recursive: true });
	writeFileSync(join(publicDir, "shell.html"), SHELL);
	for (const script of ["shared-escape.js", "shared-md.js"]) copyFileSync(join(realPublic, "js", script), join(publicDir, "js", script));

	const config = { authToken: OP_TOKEN, workspace } as LAXConfig;
	const ctx = { config, appRegistry: { get: () => undefined } } as unknown as ServerContext;
	agentServer = await startAgentOrigin({ config, publicDir: realPublic, getCtx: () => ctx, appPortsFile: join(root, "app-origin-ports.json") });

	// Some other program listening on this machine: it would hand the picture over.
	otherProgram = createServer((_req, res) => { otherProgramAsked++; res.writeHead(200, { "Content-Type": "image/png" }); res.end(PNG); });
	await listen(otherProgram);

	uiServer = createServer(async (req, res) => {
		const url = new URL(req.url || "/", "http://127.0.0.1");
		const method = req.method || "GET";
		if (await routeUiAgentPaths(method, url, req, res, config, "operator")) return;
		if (!servePublicAsset(method, url, req, res, publicDir, agentOrigin)) { res.writeHead(404); res.end(); }
	});
	config.port = await listen(uiServer);
	uiBase = `http://127.0.0.1:${config.port}`;
}, 30_000);

afterAll(async () => {
	if (!chromiumAvailable) return;
	for (const server of [agentServer, uiServer, otherProgram]) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	rmSync(root, { recursive: true, force: true });
});

type Drawn = { drawn: boolean; src: string; link: string | null; refused: string[] };

describe.skipIf(!chromiumAvailable)("a picture a chat reply embeds, in a real browser", () => {
	it("draws from the workspace, and from nowhere else the reply could name", async () => {
		const { chromium } = await import("playwright");
		const browser = await chromium.launch({ headless: true });
		try {
			const page = await browser.newPage();
			await page.goto(`${uiBase}/shell.html`);
			const draw = (reply: string) => page.evaluate((text) => (window as unknown as { __draw: (reply: string) => Promise<Drawn> }).__draw(text), reply);

			const picture = await draw("Here it is: ![x](workspace/photo-private/original.png)");
			expect(picture.src).toMatch(/^\/files\/photo-private\/original\.png\?ft=[0-9a-f]+$/);
			expect(picture).toMatchObject({ drawn: true, refused: [] });
			expect(await draw("![chart](workspace/photo-private/chart.svg)")).toMatchObject({ drawn: true, refused: [] });

			// Another listener on this machine is not the files origin, and a
			// picture on the web is not this app's: the reply shows a link, and the
			// page asks neither (web-pictures.js asks the server for a copy).
			const otherPort = (otherProgram.address() as AddressInfo).port;
			const other = `http://127.0.0.1:${otherPort}/original.png`;
			expect(await draw(`![x](${other})`)).toEqual({ drawn: false, src: "", link: other, refused: [] });
			expect(await draw("![x](https://pictures.invalid/original.png)")).toEqual({ drawn: false, src: "", link: "https://pictures.invalid/original.png", refused: [] });
			// And were one written as a picture all the same, the policy refuses it.
			const picture_ = (src: string) => page.evaluate((s) => (window as unknown as { __picture: (src: string) => Promise<Drawn> }).__picture(s), src);
			expect(await picture_(other)).toMatchObject({ drawn: false, refused: ["img-src"] });
			expect(await picture_("https://pictures.invalid/original.png")).toMatchObject({ drawn: false, refused: ["img-src"] });
			expect(otherProgramAsked).toBe(0);
		} finally {
			await browser.close();
		}
	}, 90_000);
});

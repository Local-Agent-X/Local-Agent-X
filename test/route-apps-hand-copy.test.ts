/**
 * Copying the page on screen so it can be edited by hand: who may, what a copy
 * may be of, what is written, and that saving the copy's edits tells the agent
 * to make them in the real source. The workspace is a temp folder.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handCopyAppId, handCopySourceOf } from "../src/app-runtime/hand-copy.js";
import { isMockupPage, MOCKUP_BYTES_MAX, mockupVersion } from "../src/app-runtime/mockup-document.js";
import { PHONE_TUNNEL_HEADER } from "../src/broker-transport/phone-tunnel-marker.js";
import { _resetEnforcedPlanMode, setEnforcedPlanMode } from "../src/canonical-loop/public/plan-ledger.js";
import { deriveAppChatCapability, deriveConnectorCapability } from "../src/server/app-connector-auth.js";
import type { ServerContext } from "../src/server-context.js";
import type { LAXConfig } from "../src/types.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { handleAppRoutes } from "../src/routes/apps.js";

const TOKEN = "operator-token-" + "0123456789abcdef";
const LIVE = "<!DOCTYPE html><html><head><title>Scores</title></head><body><h1>Scores</h1></body></html>";
const SOURCE_APP = "scores";

let workspace: string;
let broadcasts: unknown[];
const ctx = () => ({
	config: { workspace, port: 7007, authToken: TOKEN } as LAXConfig,
	appRegistry: { get: () => undefined, list: () => [] },
	broadcastAll: (m: unknown) => broadcasts.push(m),
}) as unknown as ServerContext;

async function post(path: string, body: Record<string, unknown>, opts: { role?: string; headers?: Record<string, string> } = {}) {
	const cap = mockResponse();
	const url = new URL("http://127.0.0.1:7007/");
	url.pathname = path;
	const handled = await handleAppRoutes("POST", url, mockJsonRequest(body, opts.headers), cap.res, ctx(), (opts.role ?? "operator") as never);
	return { handled, status: cap.status, body: cap.body ? JSON.parse(cap.body) as Record<string, unknown> : {} };
}
const copy = (over: Record<string, unknown> = {}, opts = {}) =>
	post("/api/apps/hand-copy", { html: LIVE, title: "Scores", from: { app: SOURCE_APP }, sessionId: "chat-1", ...over }, opts);
const copyFile = (app: string) => join(workspace, "apps", app, "index.html");
const nothingWritten = () => { expect(existsSync(copyFile(handCopyAppId({ kind: "app", app: SOURCE_APP })))).toBe(false); expect(broadcasts).toEqual([]); };

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "lax-hand-copy-route-"));
	mkdirSync(join(workspace, "apps", SOURCE_APP), { recursive: true });
	writeFileSync(copyFile(SOURCE_APP), "<html><body><div id=root></div><script>draw()</script></body></html>");
	broadcasts = [];
});
afterEach(() => { _resetEnforcedPlanMode(); rmSync(workspace, { recursive: true, force: true }); });

describe("POST /api/apps/hand-copy", () => {
	it("writes the copy as a mockup of its own and leaves the app alone", async () => {
		const before = readFileSync(copyFile(SOURCE_APP), "utf8");
		const r = await copy();
		expect(r.status).toBe(200);
		const app = handCopyAppId({ kind: "app", app: SOURCE_APP });
		expect(r.body).toEqual({ ok: true, app });
		const saved = readFileSync(copyFile(app), "utf8");
		expect(isMockupPage(saved)).toBe(true);
		expect(handCopySourceOf(saved)).toEqual({ kind: "app", app: SOURCE_APP });
		expect(saved).toContain("<h1>Scores</h1>");
		expect(saved).toContain("<title>Hand edits: Scores</title>");
		expect(readFileSync(copyFile(SOURCE_APP), "utf8")).toBe(before);
		expect(broadcasts).toEqual([{ type: "settings_changed", settings: { apps: true } }]);
	});

	it("copies a page this computer serves, and the same page again over its last copy", async () => {
		const from = { url: "http://localhost:5173/clients" };
		const first = await copy({ from });
		expect(first.status).toBe(200);
		const second = await copy({ from, html: LIVE.replace("Scores</h1>", "Clients</h1>") });
		expect(second.body.app).toBe(first.body.app);
		const saved = readFileSync(copyFile(String(first.body.app)), "utf8");
		expect(saved).toContain("<h1>Clients</h1>");
		expect(handCopySourceOf(saved)).toEqual({ kind: "page", url: "http://localhost:5173/clients" });
	});

	it("refuses a page from anywhere else", async () => {
		for (const from of [{ url: "https://example.com/" }, { url: "http://example.com/" }, { url: "http://127.0.0.1:80@example.com/" }, { app: "../x" }, {}, undefined]) {
			const r = await copy({ from });
			expect(r.status, JSON.stringify(from)).toBe(400);
		}
		nothingWritten();
	});

	it("refuses the agent's own credential and the paired phone", async () => {
		expect((await copy({}, { role: "agent" })).status).toBe(403);
		expect((await copy({}, { headers: { [PHONE_TUNNEL_HEADER]: "1" } })).status).toBe(403);
		nothingWritten();
	});

	it("writes nothing in plan mode", async () => {
		setEnforcedPlanMode("chat-1", true);
		const r = await copy();
		expect(r.status).toBe(409);
		expect(String(r.body.error)).toContain("plan mode");
		nothingWritten();
	});

	it("refuses a copy that still holds a script, or one of the preview's tokens", async () => {
		// One removal leaves a script behind: the copy is refused, not written.
		expect((await copy({ html: LIVE.replace("<h1>", "<scr<script></script>ipt>go()</script><h1>") })).status).toBe(422);
		for (const token of [TOKEN, deriveConnectorCapability(TOKEN), deriveAppChatCapability(TOKEN, SOURCE_APP)]) {
			expect((await copy({ html: LIVE.replace("Scores</h1>", `${token}</h1>`) })).status).toBe(422);
		}
		// A page in the Browser pane that is one of this install's apps carries that app's tokens.
		const served = { url: `http://127.0.0.1:7007/apps/${SOURCE_APP}/index.html` };
		expect((await copy({ from: served, html: LIVE.replace("Scores</h1>", `${deriveAppChatCapability(TOKEN, SOURCE_APP)}</h1>`) })).status).toBe(422);
		expect((await copy({ html: "<p>no document</p>" })).status).toBe(422);
		expect((await copy({ html: 7 })).status).toBe(400);
		expect((await copy({ sessionId: "" })).status).toBe(400);
		expect((await copy({ html: `${LIVE}${"x".repeat(MOCKUP_BYTES_MAX)}` })).status).toBe(413);
		nothingWritten();
	});

	it("does not write over a folder that holds something else", async () => {
		const app = handCopyAppId({ kind: "app", app: SOURCE_APP });
		mkdirSync(join(workspace, "apps", app), { recursive: true });
		writeFileSync(copyFile(app), "<html><body>my own app</body></html>");
		expect((await copy()).status).toBe(409);
		expect(readFileSync(copyFile(app), "utf8")).toContain("my own app");
	});
});

describe("saving a hand copy's edits", () => {
	it("tells the agent to make them in the real source, whatever the edited page says of itself", async () => {
		const { body } = await copy();
		const app = String(body.app);
		const current = readFileSync(copyFile(app), "utf8");
		const edited = current.replace("Scores</h1>", "Totals</h1>").replace(/content="app:scores"/, 'content="app:another-app"');
		const r = await post(`/api/apps/${app}/mockup`, {
			html: edited, edits: [{ kind: "text", selector: "h1", words: "Scores", before: "Scores", after: "Totals", width: 1280 }], notes: {},
			view: { name: "desktop", width: 1280, height: 800 }, version: mockupVersion(current), sessionId: "chat-1",
		});
		expect(r.status).toBe(200);
		const message = String(r.body.message);
		expect(message).toContain('I edited a copy of the app "scores" (workspace/apps/scores) by hand');
		expect(message).toContain("Make these edits in its real source");
		expect(message).not.toContain("another-app");
		const saved = readFileSync(copyFile(app), "utf8");
		expect(saved).toContain("<h1>Totals</h1>");
		expect(handCopySourceOf(saved)).toEqual({ kind: "app", app: "scores" });
	});
});

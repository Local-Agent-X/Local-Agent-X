/**
 * Saving a mockup the user edited by hand: who may, what is written, what is
 * kept first, and the message that goes back. The snapshots go to the test
 * run's own data dir (test/setup/test-env.ts); the workspace is a temp folder.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { markAsMockup, MOCKUP_BYTES_MAX, mockupVersion } from "../src/app-runtime/mockup-document.js";
import { PHONE_TUNNEL_HEADER } from "../src/broker-transport/phone-tunnel-marker.js";
import { _resetEnforcedPlanMode, setEnforcedPlanMode } from "../src/canonical-loop/public/plan-ledger.js";
import { RBACManager } from "../src/rbac.js";
import { deriveAppChatCapability, deriveAppDataCapability, deriveConnectorCapability } from "../src/server/app-connector-auth.js";
import { authorizeRequest } from "../src/server/request-auth.js";
import type { ServerContext } from "../src/server-context.js";
import { getLaxDir } from "../src/lax-data-dir.js";
import { listAppSnapshots } from "../src/tools/app-tools/snapshots.js";
import type { LAXConfig } from "../src/types.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { handleAppRoutes } from "../src/routes/apps.js";

const TOKEN = "operator-token-" + "0123456789abcdef";
const PAGE = markAsMockup("<!DOCTYPE html><html><head><title>Shop</title></head><body><p>Old</p></body></html>");
const EDITED = PAGE.replace("Old", "New");

let workspace: string;
let app: string;
let broadcasts: unknown[];
const file = () => join(workspace, "apps", app, "index.html");
const ctx = () => ({
	config: { workspace, port: 7007, authToken: TOKEN } as LAXConfig,
	appRegistry: { get: () => undefined, list: () => [] },
	broadcastAll: (m: unknown) => broadcasts.push(m),
}) as unknown as ServerContext;

async function call(method: string, body: Record<string, unknown> = {}, opts: { id?: string; role?: string; headers?: Record<string, string> } = {}) {
	const cap = mockResponse();
	const url = new URL("http://127.0.0.1:7007/");
	url.pathname = `/api/apps/${opts.id ?? app}/mockup`;
	const handled = await handleAppRoutes(method, url, mockJsonRequest(body, opts.headers), cap.res, ctx(), (opts.role ?? "operator") as never);
	return { handled, status: cap.status, body: cap.body ? JSON.parse(cap.body) as Record<string, unknown> : {}, raw: cap.body };
}
const save = (over: Record<string, unknown> = {}, opts = {}) => call("POST", {
	html: EDITED, edits: [{ kind: "text", selector: "p", words: "Old", before: "Old", after: "New", width: 1280 }], notes: {},
	view: { name: "desktop", width: 1280, height: 800 }, version: mockupVersion(readFileSync(file(), "utf8")), sessionId: "chat-1", ...over,
}, opts);
const untouched = () => { expect(readFileSync(file(), "utf8")).toBe(PAGE); expect(broadcasts).toEqual([]); };

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "lax-mockup-route-"));
	app = `shop-${randomUUID().slice(0, 8)}`;
	mkdirSync(join(workspace, "apps", app), { recursive: true });
	writeFileSync(file(), PAGE);
	broadcasts = [];
});
afterEach(() => { _resetEnforcedPlanMode(); rmSync(workspace, { recursive: true, force: true }); });

describe("GET /api/apps/<id>/mockup", () => {
	it("says whether the app is a mockup, its version, and the sizes to show it at", async () => {
		expect((await call("GET")).body).toEqual({ exists: true, mockup: true, version: mockupVersion(PAGE), viewports: { phone: { width: 390, height: 844 }, tablet: { width: 820, height: 1180 } } });
		writeFileSync(file(), "<html><body>finished</body></html>");
		expect((await call("GET")).body).toMatchObject({ exists: true, mockup: false });
		expect((await call("GET", {}, { id: "nothing-here" })).body).toMatchObject({ exists: false, mockup: false });
	});
});

describe("POST /api/apps/<id>/mockup", () => {
	it("keeps the page as it was, writes the edited one, tells open tabs, and answers with the chat's message", async () => {
		const r = await save();
		expect(r.status).toBe(200);
		expect(readFileSync(file(), "utf8")).toContain("<p>New</p>");
		const [kept] = listAppSnapshots(app);
		expect(readFileSync(join(getLaxDir(), "app-snapshots", app, `${kept.turnIdx}-${kept.ts}`, "index.html"), "utf8")).toBe(PAGE);
		expect(broadcasts).toEqual([{ type: "settings_changed", settings: { apps: true } }]);
		expect(r.body.message).toContain(`workspace/apps/${app}/index.html`);
		expect(r.body.message).toContain('retyped `p`: "Old" → "New"');
		expect(r.body.version).toBe(mockupVersion(readFileSync(file(), "utf8")));
	});

	it("never writes or returns a token the page was served with, whatever the page sends", async () => {
		const tokens = [deriveConnectorCapability(TOKEN), deriveAppChatCapability(TOKEN, app), deriveAppDataCapability(TOKEN, app)];
		const scripts = tokens.map((t) => `<script data-x>window.__LAX_CONNECTOR_TOKEN__="${t}";</script>`).join("");
		const planted = await save({ html: EDITED.replace("<head>", `<head>${scripts}`).replace("</body>", '<lax-mockup-overlay style="x"></lax-mockup-overlay></body>') });
		expect(planted.status).toBe(200);
		const saved = readFileSync(file(), "utf8");
		expect(saved).not.toMatch(/<script|__LAX_CONNECTOR_TOKEN__|overlay/);
		for (const t of tokens) expect(saved + planted.raw).not.toContain(t);

		// Moved out of its script, into the page's text or an edit: refused whole.
		writeFileSync(file(), PAGE);
		broadcasts = [];
		for (const t of [...tokens, TOKEN]) {
			expect((await save({ html: EDITED.replace("New", t) })).status).toBe(422);
			const r = await save({ edits: [{ kind: "text", selector: "p", before: "", after: t }] });
			expect(r.status).toBe(422);
			expect(r.raw).not.toContain(t);
		}
		expect((await save({ html: EDITED.replace("New", "<script>unclosed") })).status).toBe(422);
		untouched();
	});

	it("refuses a path outside the app's folder", async () => {
		const outside = join(workspace, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "index.html"), PAGE);
		for (const id of ["..%2F..%2Foutside", "..%5Coutside", "a.b", "%2e%2e"]) {
			const r = await save({}, { id });
			expect(r.status === 400 || !r.handled, id).toBe(true);
		}
		// A folder linked out of the workspace.
		const elsewhere = mkdtempSync(join(tmpdir(), "lax-mockup-elsewhere-"));
		try {
			writeFileSync(join(elsewhere, "index.html"), PAGE);
			symlinkSync(elsewhere, join(workspace, "apps", "linked"), "junction");
			expect((await save({}, { id: "linked" })).status).toBe(400);
			expect(readFileSync(join(elsewhere, "index.html"), "utf8")).toBe(PAGE);
		} finally {
			rmSync(join(workspace, "apps", "linked"), { force: true, recursive: false });
			rmSync(elsewhere, { recursive: true, force: true });
		}
		expect(readFileSync(join(outside, "index.html"), "utf8")).toBe(PAGE);
		untouched();
	});

	it("refuses the agent's own credential and the paired phone", async () => {
		expect((await save({}, { role: "agent" })).status).toBe(403);
		expect((await save({}, { headers: { [PHONE_TUNNEL_HEADER]: "1" } })).status).toBe(403);
		untouched();
	});

	it("a caller with no token, or from another site, never reaches it", () => {
		const auth = (headers: Record<string, string>) => {
			const cap = mockResponse();
			const req = Object.assign(mockJsonRequest({}, headers), { socket: { remoteAddress: "127.0.0.1" } });
			const rbac = new RBACManager(join(workspace, "rbac"), TOKEN);
			const r = authorizeRequest("POST", new URL(`http://127.0.0.1:7007/api/apps/${app}/mockup`), req, cap.res, ctx().config, rbac);
			return { handled: r.handled, status: cap.status };
		};
		expect(auth({})).toEqual({ handled: true, status: 401 });
		expect(auth({ authorization: `Bearer ${TOKEN}`, "sec-fetch-site": "cross-site" })).toEqual({ handled: true, status: 403 });
		expect(auth({ authorization: `Bearer ${TOKEN}` }).handled).toBe(false);
	});

	it("refuses in plan mode, and says so", async () => {
		setEnforcedPlanMode("chat-1", true);
		const r = await save();
		expect(r.status).toBe(409);
		expect(r.body.error).toContain("plan mode");
		untouched();
	});

	it("refuses a page over the size cap", async () => {
		expect((await save({ html: EDITED.replace("New", "x".repeat(MOCKUP_BYTES_MAX)) })).status).toBe(413);
		untouched();
	});

	it("refuses to write over a page that changed since, until told to", async () => {
		const r = await save({ version: "0000" });
		expect(r).toMatchObject({ status: 409, body: { changed: true } });
		untouched();
		expect((await save({ version: "0000", overwrite: true })).status).toBe(200);
	});

	it("refuses to write over a finished app, a missing one, or with something that is not the mockup", async () => {
		expect((await save({ html: "<p>hi</p>" })).status).toBe(422);
		expect((await save({ sessionId: "" })).status).toBe(400);
		untouched();
		writeFileSync(file(), "<html><body>the app</body></html>");
		expect((await save({ overwrite: true })).status).toBe(409);
		rmSync(file());
		expect((await call("POST", { html: EDITED, sessionId: "chat-1", overwrite: true })).status).toBe(404);
		expect(existsSync(file())).toBe(false);
	});
});

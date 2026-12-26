// The Apps page polls its list and skips the redraw when nothing changed. A
// failed poll replaces the cards with an error, so the next good poll must draw
// them again even though the list is the one drawn before the failure. These
// tests run the real apps.js against a scripted server.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const appsJs = ["shared-escape.js", "apps.js"].map((f) => readFileSync(join(jsDir, f), "utf8")).join("\n");

const app = (id: string) => ({
	id, name: id, description: "", layout: "custom", components: 1, version: 1,
	visibility: "team", updatedAt: 1, status: "active", hasBackend: false, url: `/apps/${id}`,
});
const LIST = [app("alpha"), app("beta")];

type Answer = () => Promise<Response>;
const ok = (body: unknown): Answer => async () => new Response(JSON.stringify(body), { status: 200 });
const offline: Answer = async () => { throw new TypeError("Failed to fetch"); };
const httpError = (status: number, body: string): Answer => async () => new Response(body, { status });

const open: Window[] = [];
afterEach(async () => {
	for (const w of open.splice(0)) await w.happyDOM.close();
});

function mount() {
	const w = new Window({ url: "http://127.0.0.1:7007/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
	open.push(w);
	w.document.body.innerHTML = `<div id="apps-empty" style="display:none">No apps yet</div><div id="apps-grid"></div>`;
	let answer: Answer = offline;
	Object.assign(w, {
		API: "", AUTH_TOKEN: "t", setInterval: () => 0,
		fetch: (url: string) => {
			if (url !== "/api/apps") throw new Error(`unexpected fetch: ${url}`);
			return answer();
		},
	});
	w.eval(appsJs);
	const grid = w.document.getElementById("apps-grid")!;
	const empty = w.document.getElementById("apps-empty")!;
	return {
		grid,
		load: async (next: Answer) => {
			answer = next;
			await w.eval("loadApps()");
		},
		cards: () => Array.from(grid.querySelectorAll(".app-card")).map((c) => c.getAttribute("data-app-id")),
		showsError: () => (grid.textContent ?? "").includes("Failed to load apps"),
		showsEmpty: () => empty.style.display !== "none",
	};
}

describe("the Apps page after a failed load", () => {
	it.each([
		["the server cannot be reached", [offline]],
		["two loads fail in a row", [offline, offline]],
		["the server answers 500 with a body that is not JSON", [httpError(500, "Internal Server Error")]],
	])("draws the same cards again when %s and the next load works", async (_name, failures) => {
		const page = mount();
		await page.load(ok(LIST));
		expect(page.cards()).toEqual(["alpha", "beta"]);

		for (const failure of failures) {
			await page.load(failure);
			expect(page.showsError()).toBe(true);
			expect(page.cards()).toEqual([]);
		}

		await page.load(ok(LIST));
		expect(page.cards()).toEqual(["alpha", "beta"]);
		expect(page.showsError()).toBe(false);
		expect(page.showsEmpty()).toBe(false);
	});

	it("goes back to the empty state when there are no apps", async () => {
		const page = mount();
		await page.load(ok([]));
		expect(page.showsEmpty()).toBe(true);

		await page.load(offline);
		expect(page.showsError()).toBe(true);

		await page.load(ok([]));
		expect(page.showsError()).toBe(false);
		expect(page.showsEmpty()).toBe(true);
	});

	it("draws the cards again after an HTTP error with a JSON body", async () => {
		const page = mount();
		await page.load(ok(LIST));
		await page.load(httpError(500, JSON.stringify({ error: "boom" })));
		expect(page.cards()).toEqual([]);

		await page.load(ok(LIST));
		expect(page.cards()).toEqual(["alpha", "beta"]);
		expect(page.showsEmpty()).toBe(false);
	});

	it("leaves the cards alone when an unchanged list loads, before and after a recovery", async () => {
		const page = mount();
		const unchangedLoadKeepsNodes = async () => {
			const before = Array.from(page.grid.children);
			expect(before).toHaveLength(2);
			await page.load(ok(LIST));
			const after = Array.from(page.grid.children);
			expect(after).toHaveLength(2);
			expect(after.every((node, i) => node === before[i])).toBe(true);
		};
		await page.load(ok(LIST));
		await unchangedLoadKeepsNodes();

		await page.load(offline);
		await page.load(ok(LIST));
		await unchangedLoadKeepsNodes();
	});
});

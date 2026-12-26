// Every action on the Apps page that asks the server for a change says so when
// the change was not made, and draws nothing as if it had been. fetch does not
// throw on an HTTP error, so an unread answer looks like success. These tests
// run the real apps.js, click its real buttons, and answer with the bodies the
// routes send (src/routes/apps.ts, src/routes/settings/preferences.ts).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const appsJs = ["shared-escape.js", "apps.js"].map((f) => readFileSync(join(jsDir, f), "utf8")).join("\n");

const app = (id: string, over: Record<string, unknown> = {}) => ({
	id, name: `${id} app`, description: "", layout: "custom", components: 1, version: 1,
	visibility: "team", updatedAt: 1, status: "active", hasBackend: false, url: `/apps/${id}`, source: "registry", ...over,
});

type Answer = () => Promise<Response>;
const answer = (status: number, body: unknown): Answer => async () => new Response(JSON.stringify(body), { status });
const plainText = (status: number, body: string): Answer => async () => new Response(body, { status });
const offline: Answer = async () => { throw new TypeError("Failed to fetch"); };
const MARKUP = "<img src=x onerror=1>";

const open: Window[] = [];
afterEach(async () => {
	for (const w of open.splice(0)) await w.happyDOM.close();
});

const REGISTRY = [
	{ id: "one", label: "One", models: ["one-a", "one-b"] },
	{ id: "two", label: "Two", models: ["two-a", "two-b"] },
];

async function mount(options: { apps?: unknown[]; change: Answer }) {
	const w = new Window({ url: "http://127.0.0.1:7007/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
	open.push(w);
	w.document.body.innerHTML = `<div id="apps-empty" style="display:none">No apps yet</div><div id="apps-grid"></div>
		<div id="custom-pages-section"><div id="custom-pages-list"></div></div>
		<select id="apps-provider-select" onchange="onAppsProviderChange(this.value)"></select>
		<select id="apps-model-select" onchange="onAppsModelChange(this.value)"></select>
		<input id="cfg-provider" value="one"><input id="cfg-model" value="one-b">`;
	const state = {
		"/api/apps": options.apps ?? [app("alpha"), app("beta")],
		"/api/custom-pages": [{ name: "notes", title: "Notes" }],
		"/api/settings": { provider: "one", model: "one-b" },
	} as Record<string, unknown>;
	const alerts: string[] = [];
	const changes: Array<{ method: string; url: string; body: unknown }> = [];
	const reads: string[] = [];
	const net = { down: false };
	const fetch = async (url: string, init: { method?: string; body?: string } = {}) => {
		if (net.down) return offline();
		if (init.method && init.method !== "GET") {
			changes.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined });
			return options.change();
		}
		if (!(url in state)) throw new Error(`unexpected fetch: ${url}`);
		reads.push(url);
		return new Response(JSON.stringify(state[url]), { status: 200 });
	};
	Object.assign(w, {
		API: "", AUTH_TOKEN: "t", setInterval: () => 0, fetch, apiFetch: fetch,
		apiPost: async (url: string, body: unknown) => (await fetch(url, { method: "POST", body: JSON.stringify(body) })).json(),
		confirm: () => true, alert: (m: string) => { alerts.push(String(m)); },
		laxProviderRegistry: async () => REGISTRY,
		laxProviderOptions: () => REGISTRY.map((p) => ({ value: p.id, label: p.label })),
		laxProviderModels: () => Object.fromEntries(REGISTRY.map((p) => [p.id, p.models])),
	});
	w.eval(appsJs);
	await w.eval("initAppsModelSelector()");
	await w.eval("loadApps()");
	await w.eval("loadCustomPages()");
	reads.length = 0;

	const $ = (selector: string) => w.document.querySelector(selector) as unknown as HTMLInputElement | null;
	const settle = () => new Promise((r) => setTimeout(r, 30));
	const click = async (selector: string) => {
		const el = $(selector);
		if (!el) throw new Error(`nothing matches ${selector}`);
		el.click();
		await settle();
	};
	const cardButton = (id: string, title: string) => `.app-card[data-app-id="${id}"] .app-card-actions button[title^="${title}"]`;
	return {
		state, alerts, changes, reads, net, $, click, cardButton,
		grid: () => $("#apps-grid")!.innerHTML,
		pages: () => $("#custom-pages-list")!.innerHTML,
		images: () => w.document.querySelectorAll("img").length,
		rename: async (id: string, name: string) => {
			$(`.app-card-name[data-id="${id}"]`)!.click();
			const input = $(".app-card-name-input")!;
			input.value = name;
			input.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter" }) as unknown as Event);
			await settle();
		},
		pick: async (selector: string, value: string) => {
			const el = $(selector)!;
			el.value = value;
			el.dispatchEvent(new w.Event("change") as unknown as Event);
			await settle();
		},
		pickers: () => [$("#apps-provider-select")!.value, $("#apps-model-select")!.value],
		settingsPage: () => [$("#cfg-provider")!.value, $("#cfg-model")!.value],
	};
}
type Page = Awaited<ReturnType<typeof mount>>;

const suspended = [app("alpha", { status: "suspended" }), app("beta")];
interface Action {
	name: string;
	apps?: unknown[];
	run: (page: Page) => Promise<void>;
	request: { method: string; url: string; body: unknown };
	/** The refusal the route sends. */
	refusal: [status: number, error: string];
}
const ACTIONS: Action[] = [
	{
		name: "Suspend", run: (p) => p.click(p.cardButton("alpha", "Suspend")),
		request: { method: "PATCH", url: "/api/apps/alpha", body: { status: "suspended" } }, refusal: [400, "App not found"],
	},
	{
		name: "Activate", apps: suspended, run: (p) => p.click(p.cardButton("alpha", "Reactivate")),
		request: { method: "PATCH", url: "/api/apps/alpha", body: { status: "active" } }, refusal: [400, "App is suspended"],
	},
	{
		name: "Delete app", run: (p) => p.click(p.cardButton("alpha", "Delete")),
		request: { method: "DELETE", url: "/api/apps/alpha", body: undefined }, refusal: [404, "App not found"],
	},
	{
		name: "Rename", run: (p) => p.rename("alpha", "Gamma"),
		request: { method: "POST", url: "/api/apps/alpha/rename", body: { name: "Gamma" } }, refusal: [409, 'An app named "gamma" already exists'],
	},
	{
		name: "Delete custom page", run: (p) => p.click('#custom-pages-list button[title="Delete"]'),
		request: { method: "DELETE", url: "/api/custom-pages/notes", body: undefined }, refusal: [404, "No custom page named notes"],
	},
];

describe.each(ACTIONS)("$name", ({ apps, run, request, refusal }) => {
	const attempt = async (change: Answer) => {
		const page = await mount({ apps, change });
		const cards = () => Array.from({ length: 2 }, (_, i) => {
			const card = page.$(`.app-card:nth-child(${i + 1})`)!;
			return [card.className, card.getAttribute("style"), card.querySelector(".app-card-name")?.textContent, card.querySelector(".app-card-actions")?.innerHTML];
		});
		const before = { cards: cards(), pages: page.pages() };
		await run(page);
		// Past the 180 ms a deleted card takes to leave.
		await new Promise((r) => setTimeout(r, 220));
		return { page, before, after: { cards: cards(), pages: page.pages() } };
	};

	it.each([
		["the server refuses", answer(refusal[0], { error: refusal[1] }), refusal[1]],
		["the refusal is not JSON", plainText(500, "Internal Server Error"), "500"],
		["the server cannot be reached", offline, "Failed to fetch"],
	])("when %s, says why and leaves the page as it was", async (_name, change, reason) => {
		const { page, before, after } = await attempt(change);
		expect(page.changes).toEqual([request]);
		expect(page.alerts).toHaveLength(1);
		expect(page.alerts[0]).toContain(reason);
		expect(after).toEqual(before);
	});

	it("shows a reason that holds markup as text", async () => {
		const { page } = await attempt(answer(400, { error: MARKUP }));
		expect(page.alerts).toHaveLength(1);
		expect(page.alerts[0]).toContain(MARKUP);
		expect(page.images()).toBe(0);
	});
});

describe("a change the server makes", () => {
	it("Suspend draws the app as suspended, with Activate", async () => {
		const page = await mount({ change: answer(200, { ok: true }) });
		page.state["/api/apps"] = suspended;
		await page.click(page.cardButton("alpha", "Suspend"));
		expect(page.alerts).toEqual([]);
		expect(page.reads).toEqual(["/api/apps"]);
		expect(page.$(".app-card-suspended .app-card-status")?.textContent).toBe("suspended");
		expect(page.$(page.cardButton("alpha", "Suspend"))).toBeNull();
		expect(page.$(page.cardButton("alpha", "Reactivate"))).not.toBeNull();
	});

	it("Activate draws the app as active, with Suspend", async () => {
		const page = await mount({ apps: suspended, change: answer(200, { ok: true }) });
		page.state["/api/apps"] = [app("alpha"), app("beta")];
		await page.click(page.cardButton("alpha", "Reactivate"));
		expect(page.alerts).toEqual([]);
		expect(page.reads).toEqual(["/api/apps"]);
		expect(page.$(".app-card-suspended")).toBeNull();
		expect(page.$(page.cardButton("alpha", "Suspend"))).not.toBeNull();
	});

	it("Delete takes only that card away, without reloading the list, and the next poll redraws nothing", async () => {
		const page = await mount({ change: answer(200, { ok: true, registry: true, workspace: false }) });
		const beta = page.$('.app-card[data-app-id="beta"]');
		await page.click(page.cardButton("alpha", "Delete"));
		expect(page.$('.app-card[data-app-id="alpha"]')?.style.opacity).toBe("0");
		await new Promise((r) => setTimeout(r, 220));
		expect(page.alerts).toEqual([]);
		expect(page.reads).toEqual([]);
		expect(page.$('.app-card[data-app-id="alpha"]')).toBeNull();
		page.state["/api/apps"] = [app("beta")];
		await open[0].eval("loadApps()");
		expect(page.$('.app-card[data-app-id="beta"]') === beta).toBe(true);
	});

	it("Rename draws the list again", async () => {
		const page = await mount({ change: answer(200, { ok: true, id: "gamma", name: "Gamma", renamed: true }) });
		page.state["/api/apps"] = [app("gamma"), app("beta")];
		await page.rename("alpha", "Gamma");
		expect(page.alerts).toEqual([]);
		expect(page.$(".app-card-name")?.textContent).toBe("gamma app");
	});

	it("Delete custom page loads the pages again", async () => {
		const page = await mount({ change: answer(200, { ok: true, deleted: "notes" }) });
		page.state["/api/custom-pages"] = [];
		await page.click('#custom-pages-list button[title="Delete"]');
		expect(page.alerts).toEqual([]);
		expect(page.reads).toEqual(["/api/custom-pages"]);
		expect(page.$("#custom-pages-section")?.style.display).toBe("none");
	});
});

describe("the provider and model pickers", () => {
	it("save a pick and carry it to the settings page", async () => {
		const page = await mount({ change: answer(200, { ok: true }) });
		expect(page.pickers()).toEqual(["one", "one-b"]);
		await page.pick("#apps-provider-select", "two");
		expect(page.pickers()).toEqual(["two", "two-a"]);
		expect(page.settingsPage()).toEqual(["two", "one-b"]);
		await page.pick("#apps-model-select", "two-b");
		expect(page.settingsPage()).toEqual(["two", "two-b"]);
		expect(page.changes.map((c) => c.body)).toEqual([{ provider: "two", model: "two-a" }, { provider: "two", model: "two-b" }]);
		expect(page.alerts).toEqual([]);
	});

	describe.each([["#apps-provider-select", "two"], ["#apps-model-select", "one-a"]])("%s", (picker, value) => {
		it.each([
			["the server refuses", false, `Not allowed ${MARKUP}`],
			["the server cannot be reached", true, "Failed to fetch"],
		])("when %s, says why and shows the saved choice again", async (_name, down, reason) => {
			const page = await mount({ change: answer(403, { error: reason }) });
			page.net.down = down;
			await page.pick(picker, value);
			expect(page.alerts).toHaveLength(1);
			expect(page.alerts[0]).toContain(reason);
			expect(page.images()).toBe(0);
			expect(page.pickers()).toEqual(["one", "one-b"]);
			expect(page.settingsPage()).toEqual(["one", "one-b"]);
		});
	});
});

describe("which apps offer Suspend", () => {
	it("only the ones in the app registry, the only place the server can suspend them", async () => {
		const page = await mount({
			apps: [app("registered"), app("folder", { source: "workspace" }), app("fullstack", { source: "dev-server", hasBackend: true })],
			change: answer(200, { ok: true }),
		});
		const offers = (id: string) => page.$(page.cardButton(id, "Suspend")) !== null;
		expect([offers("registered"), offers("folder"), offers("fullstack")]).toEqual([true, false, false]);
		expect(page.$(page.cardButton("folder", "Delete"))).not.toBeNull();
	});

	it("follows an app that enters the registry with nothing else about it changed", async () => {
		const page = await mount({ apps: [app("alpha", { source: "workspace" })], change: answer(200, { ok: true }) });
		page.state["/api/apps"] = [app("alpha")];
		await open[0].eval("loadApps()");
		expect(page.$(page.cardButton("alpha", "Suspend"))).not.toBeNull();
	});
});

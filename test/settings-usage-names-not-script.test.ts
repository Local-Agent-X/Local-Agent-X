// A model's name in the usage log is whatever the agent called it when it
// started a helper (`custom/<anything>`), and Settings, Usage draws it in the
// app's own window: in the by-model table, and in the per-model limit picker,
// where it is also an attribute's value. These tests run the real script on a
// usage reply whose names hold markup and quotes.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");

const HOSTILE = [
	`<img src=x onerror="window.pwned=1">`,
	`x"><img src=x onerror=window.pwned=1>`,
	`x" onmouseover="window.pwned=1" y="`,
	`a & b &quot;quoted&quot; 'single' <b>bold</b>`,
];

const open: Window[] = [];
afterEach(async () => {
	for (const w of open.splice(0)) await w.happyDOM.close();
});

/** The Usage tab after it loaded `byModel`. `escapers` are the page scripts
 *  that declare the global esc(); the last one loaded is the one that counts. */
async function mountUsage(escapers: string[], byModel: Record<string, unknown>) {
	const w = new Window({ url: "http://127.0.0.1:7007/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
	open.push(w);
	const document = w.document;
	document.body.innerHTML = `<select id="usage-period"><option value="today">Today</option></select>
		<select id="usage-model-pick" onchange="onUsageModelPick()"><option value="">Pick an API model…</option></select>
		<input id="usage-model-limit" type="number" style="display:none" onchange="saveModelBudget()"/>
		<div id="usage-stats"></div><div id="usage-by-model"></div><div id="usage-budget-status"></div>`;
	const saved: unknown[] = [];
	const page = w as unknown as Record<string, unknown>;
	page.setInterval = () => 0;
	page.apiFetch = async (url: string, init?: { method?: string; body: string }) => {
		if (init?.method === "POST" && url === "/api/settings") {
			saved.push(JSON.parse(init.body));
			return { ok: true, json: async () => ({}) };
		}
		if (url !== "/api/usage?period=today") throw new Error(`unexpected fetch: ${url}`);
		return { ok: true, json: async () => ({ authMode: "api-key", inputTokens: 1, outputTokens: 1, billableUsd: 1, byModel, budgets: { modelDailyBudgetsUsd: { other: 2 } } }) };
	};
	for (const file of [...escapers, "settings-usage.js"]) w.eval(readFileSync(join(jsDir, file), "utf8"));
	await w.eval("loadUsage()");
	return {
		saved,
		pwned: () => page.pwned,
		table: document.getElementById("usage-by-model") as unknown as HTMLElement,
		pick: document.getElementById("usage-model-pick") as unknown as HTMLSelectElement,
		limit: document.getElementById("usage-model-limit") as unknown as HTMLInputElement,
		change: (el: unknown) => (el as { dispatchEvent(e: unknown): void }).dispatchEvent(new w.Event("change")),
	};
}

const usage = (provider: string) => ({ provider, billable: true, input: 10, output: 5, cost: 1 });
const cells = (table: HTMLElement) => [...table.querySelectorAll("td")];
const attributeNames = (els: Element[]) => [...new Set(els.flatMap((el) => el.getAttributeNames()))];

// The app loads apps.js after shared-escape.js, and its esc() replaces that one.
describe.each([[["shared-escape.js"]], [["shared-escape.js", "apps.js"]]])("Settings, Usage with esc() from %j", (escapers) => {
	describe.each(HOSTILE)("a model called %s", (name) => {
		it("is shown as text in the table and the picker", async () => {
			const page = await mountUsage(escapers, { [name]: usage("custom") });
			expect(cells(page.table).slice(0, 2).map((td) => td.textContent)).toEqual(["custom", name]);
			expect(page.table.querySelectorAll("td *")).toHaveLength(0);
			expect(attributeNames(cells(page.table))).toEqual(["style"]);

			const options = [...page.pick.children];
			expect(options.map((o) => o.textContent)).toEqual(["Pick an API model…", `custom — ${name}`]);
			expect(page.pick.querySelectorAll("option *")).toHaveLength(0);
			expect(attributeNames(options)).toEqual(["value"]);
			expect(page.pwned()).toBeUndefined();
		});

		it("is picked and saved in the limit picker by its exact name", async () => {
			const page = await mountUsage(escapers, { [name]: usage("custom") });
			page.pick.selectedIndex = 1;
			page.change(page.pick);
			expect(page.pick.value).toBe(name);
			expect(page.limit.style.display).toBe("");
			page.limit.value = "3";
			page.change(page.limit);
			await expect.poll(() => page.saved).toEqual([{ modelDailyBudgetsUsd: { other: 2, [name]: 3 } }]);
		});
	});

	it.each(HOSTILE)("a provider called %s is shown as text", async (provider) => {
		const page = await mountUsage(escapers, { m: usage(provider) });
		expect(cells(page.table)[0].textContent).toBe(provider);
		expect(page.table.querySelectorAll("td *")).toHaveLength(0);
		expect([...page.pick.children].map((o) => o.textContent)).toEqual(["Pick an API model…", `${provider} — m`]);
		expect(page.pick.querySelectorAll("option *")).toHaveLength(0);
	});
});

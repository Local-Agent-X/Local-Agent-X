// Missions are read back from a jobs file that a sync pull can write, so an id
// can be any text. The list draws each one into a row whose buttons have inline
// handlers. These tests run the real scripts in a window where inline handlers
// are live, hover and click every control, and expect the exact id handed on as
// data, under the page's own esc() and under a weak one that leaves quotes alone.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import { WEAK_PAGE_ESC } from "./helpers/weak-page-esc.js";

const read = (file: string) => readFileSync(join(process.cwd(), "public", "js", file), "utf8");
const HANDLERS = ["selectCronJob", "runCronById", "cancelCronRunById", "toggleCronById", "clearCronErrorById"];

// The page's scripts in app.html's order. Only shared-escape.js declares esc(),
// so the weak one runs last to be the one in force.
const PAGE = ["shared-escape.js", "cron.js", "protocols-provenance.js", "protocols-archive.js", "protocols-packs.js", "protocols.js", "apps.js"].map(read);
const WEAK_PAGE = [...PAGE, WEAK_PAGE_ESC];
const PAGES: Array<[string, string[]]> = [
	["the whole page has loaded", PAGE],
	["a weak esc() that leaves quotes alone is in force", WEAK_PAGE],
];

const open: Window[] = [];
afterEach(async () => {
	for (const w of open.splice(0)) await w.happyDOM.close();
});

/** The missions list drawn by the real loadCronJobs, with every handler recorded instead of run. */
async function drawList(scripts: string[], job: Record<string, unknown>) {
	const w = new Window({ url: "http://127.0.0.1:7007/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
	open.push(w);
	w.document.body.innerHTML = `<div id="cron-list"></div>`;
	const page = w as unknown as Record<string, unknown>;
	page.setInterval = () => 0;
	page.apiJson = async () => ({ missions: [{ name: "Daily", schedule: "0 9 * * *", enabled: true, ...job }] });
	for (const source of scripts) w.eval(source);
	await w.eval("loadCronJobs()");
	const calls: unknown[][] = [];
	for (const name of HANDLERS) page[name] = (...args: unknown[]) => { calls.push([name, ...args]); };
	const list = w.document.getElementById("cron-list")!;
	const elements = [...list.querySelectorAll("*")];
	return {
		calls,
		pwned: () => page.pwned,
		hoverAll: () => {
			for (const el of elements) for (const type of ["mouseover", "mouseenter"]) el.dispatchEvent(new w.MouseEvent(type, { bubbles: true }));
		},
		click: (selector: string) => {
			const el = list.querySelector(selector) as unknown as HTMLElement | null;
			if (!el) throw new Error(`nothing matches ${selector}`);
			el.click();
		},
		failToLoad: () => {
			for (const el of elements) el.dispatchEvent(new w.Event("error"));
		},
		text: () => list.textContent,
		errorTitle: () => list.querySelector(".cron-row-err")?.getAttribute("title"),
		shape: {
			tags: elements.map((el) => el.tagName),
			attributes: elements.map((el) => [...el.attributes].map((a) => a.name)),
			handlers: elements.flatMap((el) => [...el.attributes].filter((a) => a.name.startsWith("on")).map((a) => a.value)),
		},
	};
}

const HOSTILE = [
	`x'+(window.pwned=1)+'`,
	`x');window.pwned=1;('`,
	`x" onmouseover="window.pwned=1" y="`,
	`"><img src=x onerror="window.pwned=1">`,
	`back\\slash 'single' "double" &#39;);window.pwned=1;(&#39;`,
];

const FAILED = { lastStatus: "failed", lastErrorMessage: "boom", consecutiveFailures: 1 };
const CONTROLS: Array<[string, Record<string, unknown>, string, string]> = [
	["Run", {}, `[title="Run now"]`, "runCronById"],
	["Stop", { isRunning: true }, `[title="Stop run"]`, "cancelCronRunById"],
	["Pause", {}, `[title="Pause"]`, "toggleCronById"],
	["Resume", { enabled: false }, `[title="Resume"]`, "toggleCronById"],
	["the error's dismiss", FAILED, `[title="Dismiss"]`, "clearCronErrorById"],
	["the row", {}, ".drill-row", "selectCronJob"],
];

describe.each(PAGES)("when %s", (_page, scripts) => {
	describe.each(["cron_abc123", ...HOSTILE])("a mission whose id is %s", (id) => {
		// One call only: a button inside the row does not also open the mission.
		it.each(CONTROLS)("hands that exact id on when %s is clicked", async (_label, job, selector, handler) => {
			const page = await drawList(scripts, { id, ...job });
			page.hoverAll();
			expect(page.calls).toEqual([]);
			page.click(selector);
			expect(page.pwned()).toBeUndefined();
			expect(page.calls).toEqual([[handler, id]]);
		});
	});

	it.each(HOSTILE)("the id %s changes no element, attribute or handler text of the row", async (id) => {
		for (const job of [FAILED, { ...FAILED, isRunning: true }]) {
			expect((await drawList(scripts, { id, ...job })).shape).toEqual((await drawList(scripts, { id: "cron_abc123", ...job })).shape);
		}
	});

	it.each(HOSTILE)("the stored error %s is only text in the row's tooltip", async (lastErrorMessage) => {
		const page = await drawList(scripts, { id: "cron_abc123", ...FAILED, lastErrorMessage });
		page.hoverAll();
		expect(page.pwned()).toBeUndefined();
		expect(page.errorTitle()).toBe(lastErrorMessage);
		expect(page.shape).toEqual((await drawList(scripts, { id: "cron_abc123", ...FAILED })).shape);
	});

	// The fail count is drawn only when it compares above zero, which no markup
	// does, so a hostile one draws no count at all.
	// No digit in the markup: Date reads "pwned=1" as a day in January. The
	// handler is quoted because happy-dom cuts an unquoted one at its second "=".
	const MARKUP = [`<img src=x onerror="window.pwned=true">`, `<b id=planted>`];
	const FIELDS: Array<[string, boolean]> = [
		["lastRun", true], ["nextRunAt", true], ["name", true], ["schedule", true], ["lastStatus", true], ["consecutiveFailures", false],
	];
	describe.each(FIELDS)("a stored %s", (field, drawn) => {
		it.each(MARKUP)("that holds %s is only text in the row", async (value) => {
			const job = { id: "cron_abc123", lastStatus: "success", lastRun: "yesterday", nextRunAt: "tomorrow" };
			const page = await drawList(scripts, { ...job, [field]: value });
			page.failToLoad();
			page.hoverAll();
			expect(page.pwned()).toBeUndefined();
			expect(page.shape).toEqual((await drawList(scripts, job)).shape);
			if (drawn) expect(page.text()).toContain(value);
			else expect(page.text()).not.toContain("fail");
		});
	});

	it("real dates and a real fail count draw as relative times and a count", async () => {
		const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
		const page = await drawList(scripts, { id: "cron_abc123", lastRun: at(-125), nextRunAt: at(150), lastStatus: "failed", consecutiveFailures: 2 });
		expect(page.text()).toContain("0 9 * * *  · last 2h ago · next in 2h · 2 fails");
		expect((await drawList(scripts, { id: "cron_abc123" })).text()).toContain("· last never");
	});
});

it.each([
	["the page's own esc() escapes quotes", PAGE, "&quot;"],
	["the weak esc() in force leaves quotes alone", WEAK_PAGE, '"'],
])("%s", (_label, scripts, quote) => {
	const w = new Window({ url: "http://127.0.0.1:7007/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
	open.push(w);
	for (const source of scripts) w.eval(source);
	expect(w.eval(`esc('"')`)).toBe(quote);
});

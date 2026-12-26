// An app's name is the <title> of a page the agent wrote, and a file's name is
// whatever the agent called it. Both are drawn into the app shell's own window,
// beside buttons with inline handlers. Escaping cannot make a name safe inside
// a handler's text: the parser decodes &#39; to a quote before the handler
// runs. These tests click the real buttons, with inline handlers live, on
// items whose names carry script.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const read = (file: string) => readFileSync(join(jsDir, file), "utf8");

/** Names that run `pwned = 1` when pasted into a handler's single-quoted string,
 *  that close the attribute, and that add markup. */
const HOSTILE = [
	`x');window.pwned=1;('`,
	`x" onmouseover="window.pwned=1" y="`,
	`<img src=x onerror="window.pwned=1">`,
	`back\\slash 'single' "double" &#39;);window.pwned=1;(&#39;`,
];

type Call = unknown[];
interface Page {
	run: (code: string) => unknown;
	click: (selector: string) => void;
	calls: Call[];
	pwned: () => unknown;
	document: Window["document"];
}

const open: Window[] = [];
afterEach(async () => {
	for (const w of open.splice(0)) await w.happyDOM.close();
});

/** A window that runs inline handlers, as the browser does, with `files` loaded as
 *  its scripts, `answers` served by fetch, and `record` functions replaced by ones
 *  that note their arguments (the button itself is noted as "<button>"). */
function mount(files: string[], answers: Record<string, unknown>, record: string[]): Page {
	const w = new Window({ url: "http://127.0.0.1:7007/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
	open.push(w);
	w.document.body.innerHTML = `<div id="apps-grid"></div>
		<div id="custom-pages-section"><div id="custom-pages-list"></div></div>
		<div id="ide-file-tree"></div>`;
	const calls: Call[] = [];
	const page = w as unknown as Record<string, unknown>;
	page.API = "";
	page.AUTH_TOKEN = "t";
	page.setInterval = () => 0;
	page.fetch = async (url: string) => {
		if (!(url in answers)) throw new Error(`unexpected fetch: ${url}`);
		return { ok: true, json: async () => answers[url] };
	};
	const run = (code: string) => w.eval(code);
	for (const file of files) run(read(file));
	for (const name of record) {
		page[name] = (...args: unknown[]) => {
			calls.push([name, ...args.map((a) => (a && typeof a === "object" ? `<${(a as Element).tagName.toLowerCase()}>` : a))]);
		};
	}
	return {
		run, calls, document: w.document, pwned: () => page.pwned,
		click: (selector) => {
			const el = w.document.querySelector(selector) as unknown as HTMLElement | null;
			if (!el) throw new Error(`nothing matches ${selector}`);
			el.click();
		},
	};
}

const ACTIONS = ["openApp", "openAppCodeSession", "exportApp", "suspendApp", "activateApp", "restartBackend", "deleteApp", "renameApp"];

async function mountApps(app: Record<string, unknown>): Promise<Page> {
	const page = mount(["shared-escape.js", "apps.js"], {
		"/api/apps": [{
			id: "demo", name: "Demo", description: "", layout: "custom", components: 1, version: 1,
			visibility: "team", updatedAt: 1, status: "active", hasBackend: true, url: "http://127.0.0.1:7007/apps/demo", ...app,
		}],
	}, ACTIONS);
	await page.run("loadApps()");
	expect(page.document.querySelectorAll("#apps-grid .app-card")).toHaveLength(1);
	return page;
}

const button = (title: string) => `#apps-grid .app-card-actions button[title^="${title}"]`;

describe.each(HOSTILE)("an app called %s", (name) => {
	it.each([
		["Edit", "openAppCodeSession", []],
		["Export", "exportApp", []],
		["Suspend", "suspendApp", []],
		["Restart", "restartBackend", ["<button>"]],
		["Delete", "deleteApp", []],
	])("%s gets its exact name and id, and runs nothing from them", async (title, action, rest) => {
		for (const id of ["demo", name]) {
			const page = await mountApps({ id, name });
			page.click(button(title));
			expect(page.pwned()).toBeUndefined();
			expect(page.calls).toEqual([[action, id, name, ...rest]]);
		}
	});

	it("Activate gets the exact id", async () => {
		const page = await mountApps({ id: name, name, status: "suspended" });
		page.click(button("Reactivate"));
		expect(page.pwned()).toBeUndefined();
		expect(page.calls).toEqual([["activateApp", name]]);
	});

	it("the card and its Open button open the exact address", async () => {
		for (const [url, opened] of [[`/apps/${name}`, `/apps/${name}`], ["", `/apps/${name}`]]) {
			const page = await mountApps({ id: name, name, url });
			page.click("#apps-grid .app-card");
			page.click(button("Open"));
			expect(page.pwned()).toBeUndefined();
			// Once each: the button's click does not reach the card.
			expect(page.calls).toEqual([["openApp", opened], ["openApp", opened]]);
		}
	});
});

describe.each(HOSTILE)("a custom page called %s", (name) => {
	const mountPages = async () => {
		const page = mount(["shared-escape.js", "apps.js"], { "/api/custom-pages": [{ name, title: "Page" }] }, ["open", "deleteCustomPage"]);
		await page.run("loadCustomPages()");
		return page;
	};

	it("opens by its exact name and runs nothing from it", async () => {
		const page = await mountPages();
		page.click("#custom-pages-list .app-card");
		expect(page.pwned()).toBeUndefined();
		expect(page.calls).toEqual([["open", `/${name}.html`, "_blank"]]);
	});

	it("is deleted by its exact name, without opening it", async () => {
		const page = await mountPages();
		page.click('#custom-pages-list button[title="Delete"]');
		expect(page.pwned()).toBeUndefined();
		expect(page.calls).toEqual([["deleteCustomPage", name]]);
	});

	it("shows its name as text", async () => {
		const page = await mountPages();
		expect(page.document.querySelector("#custom-pages-list .app-card-footer span")?.textContent).toBe(`/${name}.html`);
		expect(page.document.querySelectorAll("#custom-pages-list img")).toHaveLength(0);
	});
});

describe.each(HOSTILE)("an app file called %s", (name) => {
	// The two callers: the App IDE's own list and the right panel's Code view.
	it.each(["ideViewFile", "openPreviewFile"])("is opened through %s by its exact name and runs nothing from it", async (pick) => {
		const page = mount(["shared-escape.js", "apps-ide-tools-files.js"], { "/api/apps/demo/files": ["index.html", name] }, ["ideViewFile", "openPreviewFile"]);
		await page.run(`loadAppFileTree(document.getElementById("ide-file-tree"), "demo", "${pick}")`);
		expect(page.document.querySelectorAll("#ide-file-tree .ide-file-item")).toHaveLength(2);
		page.click("#ide-file-tree .ide-file-item:nth-child(2)");
		page.click("#ide-file-tree .ide-file-item:nth-child(1)");
		expect(page.pwned()).toBeUndefined();
		expect(page.calls).toEqual([[pick, name], [pick, "index.html"]]);
	});
});

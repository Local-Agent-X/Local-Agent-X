// An installed pack's name is the name of its folder under
// workspace/protocols/imported, read back as it stands. The installer makes that
// name plain, but a folder copied in by hand or brought by sync can hold a quote.
// These tests run the page's real scripts on such names and use the controls: a
// name must come back whole, and never run, under the page's own esc() and under
// a weak one that leaves quotes alone.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInContext } from "node:vm";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import { getRuntimeConfig, setRuntimeConfig } from "../src/config.js";
import { importedProtocolsDir } from "../src/protocols/loader.js";
import { listInstalledSkills } from "../src/protocols/skills-install.js";
import { WEAK_PAGE_ESC } from "./helpers/weak-page-esc.js";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (file: string) => readFileSync(join(publicDir, file), "utf8");

/** The page's scripts in app.html's order: the Protocols page's own, and every
 *  one that declares a global escaper. */
const pageScripts = (() => {
	const all = [...read("app.html").matchAll(/<script src="\/(js\/[^"?]+)[^"]*"><\/script>/g)].map((m) => m[1]);
	return all.filter((f) => f.startsWith("js/protocols") || /^function esc(Attr)?\(/m.test(read(f)));
})();

/** What runs after the page's scripts, by which esc() that leaves in force. */
const ESCAPERS: Array<[string, string]> = [["the page's own esc", ""], ["a weak esc that leaves quotes alone", WEAK_PAGE_ESC]];

const NAMES = [
	`a');window.__planted=1;('`,
	`x" onmouseover="window.pwned=1" y="`,
	`x"><img src=x onerror="window.pwned=1">`,
	`a & b &quot;c&quot; &#39;d&#39;`,
	"plain-pack",
];

const open: Window[] = [];
afterEach(async () => {
	for (const w of open.splice(0)) await w.happyDOM.close();
});

async function mountPacks(name: string, escaper: string) {
	const w = new Window({ url: "http://127.0.0.1:7007/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
	open.push(w);
	const document = w.document;
	document.body.innerHTML = `<div id="protocols-list-view"></div><div id="protocol-detail-wrap"></div>
		<span id="protocol-count"></span><button id="protocol-archived-toggle"></button>
		<button id="protocol-packs-toggle"></button><div id="protocol-tree"></div><div id="protocol-view"></div>`;
	const calls: string[] = [];
	const imports: Array<Record<string, unknown>> = [];
	const page = w as unknown as Record<string, unknown>;
	page.confirm = () => true;
	page.apiFetch = async (url: string, init?: { method?: string; body?: string }) => {
		const body = init?.body ? JSON.parse(init.body) : undefined;
		if (init?.method) calls.push(`${init.method} ${url} ${JSON.stringify(body ?? null)}`);
		let reply: unknown = { ok: true, protocols: [], archived: [] };
		if (url === "/api/protocols/packs") {
			reply = { packs: [{ name, source: { repo: "o/r", ref: "main", commit: "abc", license: "MIT", url: "https://github.com/o/r", files: ["SKILL.md"], lint: [] } }] };
		} else if (url.endsWith("/refresh")) {
			reply = { ok: true, repo: "o/r", ref: "main", installedCommit: "abc", upstreamCommit: "def", changedFiles: ["SKILL.md"], patch: "+x", applied: body.apply === true };
		} else if (url === "/api/protocols/import") {
			imports.push(body);
			const installed = [name, "other"].map((n) => ({ name: n, path: n, description: "d", files: ["SKILL.md"], warnings: [] }));
			reply = { ok: true, repo: "o/r", ref: "main", commit: "abc", installed, skipped: [], notInstalled: {} };
		}
		return { ok: true, status: 200, json: async () => reply };
	};
	// Run as scripts, not eval: a page's scripts see each other's top-level let.
	const run = (code: string) => runInContext(code, w) as unknown;
	for (const file of pageScripts) run(read(file));
	run(escaper);
	await run("protocolPacksLoad()");
	run("protocolPacksRender()");
	const view = document.getElementById("protocol-view") as unknown as HTMLElement;
	return {
		view, calls, imports, page,
		run,
		button: (label: string) => [...view.querySelectorAll("button")].find((b) => b.textContent === label),
		/** Every handler attribute's text on the page, and proof no name ran. */
		handlers: () => [...view.querySelectorAll("*")].flatMap((el) => el.getAttributeNames().filter((a) => a.startsWith("on")).map((a) => `${a}=${el.getAttribute(a)}`)),
		expectNothingRan: () => {
			expect(page.__planted).toBeUndefined();
			expect(page.pwned).toBeUndefined();
			expect(view.querySelectorAll("img")).toHaveLength(0);
		},
	};
}

/** The same handlers a harmless name gets: the name adds and changes none. */
async function handlersFor(name: string, escaper: string, steps: (p: Awaited<ReturnType<typeof mountPacks>>) => Promise<void>) {
	const p = await mountPacks(name, escaper);
	await steps(p);
	return p.handlers();
}

const preview = async (p: Awaited<ReturnType<typeof mountPacks>>) => {
	(p.view.querySelector("#pack-repo") as HTMLInputElement).value = "o/r";
	await p.run("protocolPackPreview()");
};
const checkForUpdate = async (p: Awaited<ReturnType<typeof mountPacks>>) => {
	p.button("Check for update")!.click();
	await expect.poll(() => p.button("Apply update")).toBeDefined();
};

it("loads the escapers the page has in force, and can put a weak esc in their place", async () => {
	expect(pageScripts).toEqual([
		"js/shared-escape.js", "js/protocols-provenance.js", "js/protocols-archive.js", "js/protocols-packs.js", "js/protocols.js",
	]);
	const quoteUnder = async (escaper: string) => (await mountPacks("plain-pack", escaper)).run(`esc('"')`);
	expect(await quoteUnder("")).toBe("&quot;");
	expect(await quoteUnder(WEAK_PAGE_ESC)).toBe('"'); // quotes pass through
});

it("lists a pack under its folder's name, quotes and all", () => {
	const before = getRuntimeConfig();
	const workspace = mkdtempSync(join(tmpdir(), "lax-pack-names-"));
	try {
		setRuntimeConfig({ ...before, workspace });
		const dir = join(importedProtocolsDir(), NAMES[0]);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "source.json"), JSON.stringify({ version: 1, repo: "o/r" }));
		expect(listInstalledSkills().map((s) => s.name)).toEqual([NAMES[0]]);
	} finally {
		setRuntimeConfig(before);
		rmSync(workspace, { recursive: true, force: true });
	}
});

describe.each(ESCAPERS)("under %s", (_label, escaper) => describe.each(NAMES)("a pack called %s", (name) => {
	const refresh = `POST /api/protocols/${encodeURIComponent(name)}/refresh`;

	it("is checked for an update, then updated, by its exact name", async () => {
		const p = await mountPacks(name, escaper);
		await checkForUpdate(p);
		p.expectNothingRan();
		p.button("Apply update")!.click();
		await expect.poll(() => p.calls).toEqual([`${refresh} {}`, `${refresh} {"apply":true}`]);
		p.expectNothingRan();
	});

	it("is removed by its exact name", async () => {
		const p = await mountPacks(name, escaper);
		p.button("Remove")!.click();
		await expect.poll(() => p.calls).toEqual([`DELETE /api/protocols/packs/${encodeURIComponent(name)} null`]);
		p.expectNothingRan();
	});

	it("is unticked and ticked in the preview by its exact name", async () => {
		const p = await mountPacks(name, escaper);
		await preview(p);
		const box = p.view.querySelector(".pack-row input") as HTMLInputElement;
		box.click();
		expect(p.run("[...packPreview.checked]")).toEqual(["other"]);
		box.click();
		expect(p.run("[...packPreview.checked]")).toEqual(["other", name]);
		box.click();
		await p.run("protocolPackInstall()");
		expect(p.imports.at(-1)).toMatchObject({ only: ["other"] });
		p.expectNothingRan();
	});

	it("puts nothing of its own in any handler", async () => {
		for (const steps of [checkForUpdate, preview]) {
			expect(await handlersFor(name, escaper, steps)).toEqual(await handlersFor("harmless", escaper, steps));
		}
	});
}));

// A chat pulled by sync is stored as the other machine wrote it: nothing
// checks its messages' roles or its id. The all-chats search (runGlobalSearch
// in public/js/chat-extras.js) puts both in its result rows, so neither may
// become markup or script. The page runs here with inline handlers on, and the
// rows are really clicked.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const read = (file: string) => readFileSync(join(jsDir, file), "utf8");

type Page = {
	runGlobalSearch: (query: string) => Promise<void>;
	apiFetch: () => Promise<{ json: () => Promise<unknown> }>;
	selectChat: (id: string) => void;
	__pwned?: unknown;
};

let w: Window;
let selected: string[];
const page = () => w as unknown as Page;
const overlay = () => w.document.getElementById("global-search-overlay")!;
const results = () => w.document.getElementById("global-search-results")!;

async function search(role: unknown, sessionId = "chat-1"): Promise<void> {
	page().apiFetch = async () => ({
		json: async () => ({ results: [{ sessionId, title: "A chat", matches: [{ role, snippet: "say hello", index: 0 }] }] }),
	});
	await page().runGlobalSearch("hello");
}

const click = (selector: string) =>
	results().querySelector(selector)!.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));

beforeEach(() => {
	w = new Window({
		url: "http://127.0.0.1:7007/",
		settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
	});
	w.document.body.innerHTML =
		'<div id="global-search-overlay" style="display:flex"><div><input id="global-search-input"><div id="global-search-results"></div></div></div>';
	selected = [];
	page().selectChat = (id) => { selected.push(id); };
	for (const file of ["shared-escape.js", "chat-extras.js"]) w.eval(read(file));
});

afterEach(async () => { await w.happyDOM.close(); });

describe("all-chats search: stored values in a result row", () => {
	it.each(["user", "assistant", "system", "tool"])("names the role %s", async (role) => {
		await search(role);
		expect(results().querySelector(".gs-result-match")!.textContent).toBe(`${role}: say hello`);
	});

	it.each([["<img src=x onerror=window.__pwned=1>"], ["narrator"], [""], [null], [{ a: 1 }]])("shows the role %j as unknown", async (role) => {
		await search(role);
		expect(results().querySelector("img")).toBeNull();
		expect(results().querySelector(".gs-result-match")!.textContent).toBe("unknown: say hello");
		expect(page().__pwned).toBeUndefined();
	});

	it.each(["chat-1", "x');window.__pwned=1;('", 'x" onmouseover="window.__pwned=1', "a&#39;b<c>"])("opens exactly the chat %j on a click", async (id) => {
		await search("user", id);
		click(".gs-result");
		expect(selected).toEqual([id]);
		expect(page().__pwned).toBeUndefined();
		expect(overlay().style.display).toBe("none");
		expect(results().querySelector(".gs-result")!.getAttribute("onclick")).not.toContain(id);
	});

	it("opens the chat on a click anywhere in the row", async () => {
		await search("user");
		click("mark");
		expect(selected).toEqual(["chat-1"]);
		expect(overlay().style.display).toBe("none");
	});
});

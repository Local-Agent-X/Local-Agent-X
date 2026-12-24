// @vitest-environment happy-dom
//
// GET /api/sessions/search trims the text before it searches and refuses fewer
// than 2 characters. The all-chats search (runGlobalSearch in
// public/js/chat-extras.js) must read the typed text the same way, or a space
// at either end finds messages and marks nothing in them.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const read = (file: string) => readFileSync(join(jsDir, file), "utf8");

async function search(query: string, snippet: string) {
	const apiFetch = vi.fn(async (_url: string) => ({
		json: async () => ({ results: [{ sessionId: "s1", title: "A chat", matches: [{ role: "user", snippet, index: 0 }] }] }),
	}));
	// The page's classic scripts share one scope; the real esc() comes from shared-escape.js.
	const run = new Function("apiFetch", `${read("shared-escape.js")}\n${read("chat-extras.js")}\nreturn runGlobalSearch;`)(apiFetch) as (q: string) => Promise<void>;
	await run(query);
	const el = document.getElementById("global-search-results") as HTMLElement;
	return { el, urls: apiFetch.mock.calls.map(([url]) => url), marked: [...el.querySelectorAll("mark")].map((m) => m.textContent) };
}

describe("all-chats search with spaces around the text", () => {
	beforeEach(() => {
		document.body.innerHTML = '<input id="global-search-input"><div id="global-search-results"></div>';
	});

	it.each([
		["hello ", "say hello.", "hello"],
		[" hello", "(hello)", "hello"],
		["c++ ", "I use c++.", "c++"],
		["ab", "cab.", "ab"],
		[" two words ", "just two words.", "two words"],
	])("searches for and marks %j without its outer spaces", async (query, snippet, text) => {
		const { el, urls, marked } = await search(query, snippet);
		expect(marked).toEqual([text]);
		expect(urls).toEqual([`/api/sessions/search?q=${encodeURIComponent(text)}`]);
		expect(el.querySelector(".gs-result-match")?.textContent).toBe(`user: ${snippet}`);
	});

	it.each(["", "  ", "     ", "a", "a ", " a"])("asks for 2 characters on %j and sends nothing", async (query) => {
		const { el, urls } = await search(query, "a  b");
		expect(el.textContent).toBe("Type at least 2 characters");
		expect(urls).toEqual([]);
	});

	it("leaves the search box as typed", async () => {
		const input = document.getElementById("global-search-input") as HTMLInputElement;
		input.value = "hello ";
		await search(input.value, "say hello.");
		expect(input.value).toBe("hello ");
	});
});

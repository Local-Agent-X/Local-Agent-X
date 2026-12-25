// @vitest-environment happy-dom
//
// The all-chats search (runGlobalSearch in public/js/chat-extras.js) marks the
// typed text inside each snippet. The server matches that text literally, so
// the page must too: text that means something in a regular expression, or that
// HTML escaping rewrites, is still just text.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const jsDir = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const read = (file: string) => readFileSync(join(jsDir, file), "utf8");

async function search(query: string, snippet: string): Promise<HTMLElement> {
	const apiFetch = vi.fn(async () => ({
		json: async () => ({ results: [{ sessionId: "s1", title: "A chat", matches: [{ role: "user", snippet, index: 0 }] }] }),
	}));
	// The page's classic scripts share one scope; the real esc() comes from shared-escape.js.
	const run = new Function("apiFetch", `${read("shared-escape.js")}\n${read("chat-extras.js")}\nreturn runGlobalSearch;`)(apiFetch) as (q: string) => Promise<void>;
	await run(query);
	return document.getElementById("global-search-results") as HTMLElement;
}

const marked = (el: HTMLElement) => [...el.querySelectorAll("mark")].map((m) => m.textContent);

describe("all-chats search highlighting", () => {
	beforeEach(() => {
		document.body.innerHTML = '<div id="global-search-results"></div>';
	});

	it.each([
		["c++", "I like C++ and c++ too", ["C++", "c++"]],
		["foo(", "call foo(1) here", ["foo("]],
		["a.b", "axb then a.b", ["a.b"]],
		["\\d", "7 or \\d", ["\\d"]],
		["a & b", "see a & b", ["a & b"]],
		["<b>", "a <b> tag", ["<b>"]],
		["it's", "so it's fine", ["it's"]],
		["amp", "R&D has an amp", ["amp"]],
		["hello", "Hello, hello", ["Hello", "hello"]],
	])("marks %j literally", async (query, snippet, expected) => {
		const el = await search(query, snippet);
		expect(el.textContent).not.toContain("Search error");
		expect(marked(el)).toEqual(expected);
		expect(el.querySelector(".gs-result-match")?.textContent).toBe(`user: ${snippet}`);
	});

	it("keeps HTML in a snippet as text, marked or not", async () => {
		const el = await search("<img", "<img src=x> <script>1</script>");
		expect(marked(el)).toEqual(["<img"]);
		expect(el.querySelector("img, script")).toBeNull();
	});
});

// @vitest-environment happy-dom
//
// The document-level key handler in chat-extras.js runs on every key press in
// the web UI. It called closeForkTree() on Escape long after the fork feature
// (and that function) was removed, so every Escape threw
// "ReferenceError: closeForkTree is not defined" in the console.
//
// The script is a classic browser script whose helpers are globals from other
// files, so a call to a function nobody defines is invisible to the compiler.
// Run the real handler here with only what the page provides, and check that
// no public/js file still names the removed fork tree.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const jsDir = join(here, "../public/js");

type KeyHandler = (e: Partial<KeyboardEvent>) => void;

// Evaluates chat-extras.js and returns the keydown handler it registered on
// the document. Calling it directly makes a throw inside it reach the test,
// whatever the DOM implementation does with errors from listeners.
function loadKeyHandler(): KeyHandler {
	const handlers: KeyHandler[] = [];
	const add = vi.spyOn(document, "addEventListener").mockImplementation(((type: string, fn: KeyHandler) => {
		if (type === "keydown") handlers.push(fn);
	}) as typeof document.addEventListener);
	try {
		new Function(readFileSync(join(jsDir, "chat-extras.js"), "utf8"))();
	} finally {
		add.mockRestore();
	}
	expect(handlers).toHaveLength(1);
	return handlers[0];
}

describe("the chat key handler (chat-extras.js)", () => {
	beforeEach(() => {
		document.body.innerHTML = `
			<div id="global-search-overlay" style="display:none"><div>
				<input id="global-search-input" />
				<div id="global-search-results"></div>
			</div></div>`;
	});

	it("Escape closes the search overlay and throws nothing", () => {
		const onKey = loadKeyHandler();
		const overlay = document.getElementById("global-search-overlay") as HTMLElement;
		overlay.style.display = "flex";
		expect(() => onKey({ key: "Escape" })).not.toThrow();
		expect(overlay.style.display).toBe("none");
	});

	it("Escape with no overlay on the page throws nothing", () => {
		const onKey = loadKeyHandler();
		document.body.innerHTML = "";
		expect(() => onKey({ key: "Escape" })).not.toThrow();
	});

	it("Ctrl+Shift+F opens the search overlay", () => {
		const onKey = loadKeyHandler();
		const preventDefault = vi.fn();
		onKey({ key: "F", ctrlKey: true, shiftKey: true, preventDefault });
		expect(preventDefault).toHaveBeenCalledOnce();
		expect((document.getElementById("global-search-overlay") as HTMLElement).style.display).toBe("flex");
	});
});

describe("the removed fork tree", () => {
	it("is named by no script under public/js", () => {
		const named = readdirSync(jsDir, { recursive: true, encoding: "utf8" })
			.filter((f) => f.endsWith(".js"))
			.filter((f) => /closeForkTree|showForkTree|forkAtMessage|fork-tree/.test(readFileSync(join(jsDir, f), "utf8")));
		expect(named).toEqual([]);
	});
});

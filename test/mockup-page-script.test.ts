// @vitest-environment happy-dom
//
// The page's half of editing a mockup by hand (public/js/mockup-page-log.js,
// mockup-page-edit.js), installed by the real frame bridge in this document.
// happy-dom lays nothing out, so what needs a layout (dragging, dropping,
// resizing by a handle) is driven in test/mockup-editor-browser.test.ts; here:
// who may give orders, selectors, the record of each kind of edit, undo and
// redo, and the document that is sent.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (file: string) => readFileSync(join(publicDir, "js", file), "utf8");
const UI = "http://127.0.0.1:7007";

type Edit = { kind: string; by?: string; selector: string; now?: string; words: string; before?: unknown; after?: unknown; note?: number; styles?: Record<string, string> };
type Log = {
	start(el: Element): Record<string, unknown>; styled(from: unknown, kind: string): unknown; reorder(el: Element, parent: Element, next: Node | null): unknown;
	remove(el: Element): unknown; startText(el: Element): unknown; finishText(from: unknown, keep: boolean): unknown; note(el: Element, id: number): unknown;
	undo(): Element | null; redo(): Element | null; edits(): Edit[]; html(): string;
};

let posted: Array<Record<string, unknown>>;
let deliver: (data: unknown, from?: { origin?: string; source?: unknown }) => void;
const wired: Array<[string, EventListener, unknown]> = [];
const $ = (sel: string) => document.querySelector(sel) as HTMLElement;

/** The bridge in this document, as if framed by the shell. */
function installBridge() {
	const parent = { postMessage: (m: Record<string, unknown>) => posted.push(m) };
	const page = new Proxy(window, {
		get: (target, key) => {
			if (key === "parent") return parent;
			const value = Reflect.get(target, key) as unknown;
			return typeof value === "function" && !/^[A-Z]/.test(String(key)) ? value.bind(target) : value;
		},
		set: (target, key, value) => Reflect.set(target, key, value),
	});
	const handlers: Array<(e: unknown) => void> = [];
	const add = window.addEventListener.bind(window);
	vi.spyOn(window, "addEventListener").mockImplementation(((type: string, fn: EventListener, opts: unknown) => {
		if (type === "message") { handlers.push(fn as never); return; }
		wired.push([type, fn, opts]);
		add(type, fn, opts as never);
	}) as never);
	new Function("window", `${["apps-error-pipe-core.js", "mockup-page-log.js", "mockup-page-edit.js", "apps-ide-frame-bridge.js"].map(read).join("\n")}\n__laxInstallIdeFrameBridge([${JSON.stringify(UI)}]);`)(page);
	deliver = (data, from = {}) => { for (const h of handlers) h({ data, origin: from.origin ?? UI, source: from.source ?? parent }); };
}

/** The bridge's own selector, read from the state it posts for a clicked element. */
function press(el: Element) {
	el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
	el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
}
const key = (k: string, more = {}) => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...more }));
const state = () => posted.filter((m) => m.type === "lax-mockup-state").pop() as { count: number; canUndo: boolean; canRedo: boolean; selected: { selector: string; note: number } | null };
const selectorFor = (el: Element) => { press(el); return state().selected!.selector; };
function sent(): { html: string; edits: Edit[]; nonce: string } {
	deliver({ type: "lax-mockup-order", order: "save", nonce: "n1" });
	return posted.filter((m) => m.type === "lax-mockup-doc").pop() as never;
}

beforeEach(() => {
	posted = [];
	document.documentElement.innerHTML = '<head><meta name="lax-mockup" content="1"><title>t</title><style>p{position:static}</style></head><body></body>';
	document.body.innerHTML = '<ul><li class="a">One</li><li class="a">Two</li><li class="a">Three</li></ul><p id="p">Hello <b>big</b> world</p>';
	delete (window as unknown as Record<string, unknown>).__laxIdeFrameBridge;
	installBridge();
	deliver({ type: "lax-mockup-edit", on: true });
});

afterEach(() => {
	deliver({ type: "lax-mockup-edit", on: false });
	vi.restoreAllMocks();
	for (const [type, fn, opts] of wired.splice(0)) window.removeEventListener(type, fn, opts as never);
});

describe("who may edit", () => {
	it("takes orders only from its parent, at the UI's origin", () => {
		deliver({ type: "lax-mockup-edit", on: false });
		posted = [];
		for (const from of [{ origin: "http://127.0.0.1:51301" }, { source: { postMessage: () => {} } }]) {
			deliver({ type: "lax-mockup-edit", on: true }, from);
			expect($("lax-mockup-overlay")).toBeNull();
		}
		deliver({ type: "lax-mockup-edit", on: true });
		expect($("lax-mockup-overlay")).not.toBeNull();
		posted = [];
		deliver({ type: "lax-mockup-order", order: "save", nonce: "n" }, { origin: "http://127.0.0.1:51301" });
		expect(posted).toEqual([]);
	});

	it("does nothing on an order while editing is off, or on a name that is not an order", () => {
		deliver({ type: "lax-mockup-order", order: "constructor" });
		deliver({ type: "lax-mockup-edit", on: false });
		posted = [];
		deliver({ type: "lax-mockup-order", order: "save", nonce: "n" });
		expect(posted).toEqual([]);
	});

	it("the page's own buttons and links do nothing while editing, and work again after", () => {
		const clicked = vi.fn();
		$("#p").addEventListener("click", clicked);
		$("#p").click();
		expect(clicked).not.toHaveBeenCalled();
		deliver({ type: "lax-mockup-edit", on: false });
		$("#p").click();
		expect(clicked).toHaveBeenCalledOnce();
	});
});

describe("a selector names one element", () => {
	it.each([
		["a class shared by siblings", '<div><i class="x">1</i><i class="x">2</i></div>', "i.x:last-child"],
		["the same block three times over", '<section><div><p>1</p></div><div><p>2</p></div></section><section><div><p>3</p></div><div><p id="">4</p></div></section>', "section:last-child div:last-child p"],
		["an id used twice", '<div><span id="dup">1</span></div><div><span id="dup">2</span></div>', "div:last-child span"],
		["class names that need escaping", '<div class="md:w-1/2 p-[3px]">1</div><div class="w-1/2">2</div>', "div"],
	])("%s", (_name, html, target) => {
		document.body.innerHTML = html;
		for (const el of [$(target), ...document.body.querySelectorAll("*")]) {
			const selector = selectorFor(el);
			expect([...document.querySelectorAll(selector)], selector).toEqual([el]);
		}
	});
});

describe("the record of each kind of edit", () => {
	it("delete: what was removed, by the name it had", () => {
		const second = document.querySelectorAll("li")[1];
		const name = selectorFor(second);
		key("Delete");
		expect(document.querySelectorAll("li")).toHaveLength(2);
		expect(sent().edits).toMatchObject([{ kind: "delete", selector: name, words: "Two" }]);
	});

	it("text: before and after, and Escape leaves it as it was", () => {
		press($("#p"));
		key("Enter");
		$("#p").firstChild!.nodeValue = "Goodbye ";
		$("#p").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		expect($("#p").textContent).toBe("Hello big world");
		expect(state().count).toBe(0);

		$("#p").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
		$("#p").textContent = "Goodbye";
		$("#p").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		expect(sent().edits).toMatchObject([{ kind: "text", selector: "#p", before: "Hello big world", after: "Goodbye" }]);
		expect($("#p").hasAttribute("contenteditable")).toBe(false);
	});

	it("offset: arrow keys shift an element, held down they are one edit", () => {
		press($("#p"));
		for (let i = 0; i < 3; i++) key("ArrowRight", { shiftKey: true });
		expect($("#p").style.position).toBe("relative");
		expect(state().count).toBe(1);
		const [edit] = sent().edits;
		expect(edit).toMatchObject({ kind: "move", by: "offset", selector: "#p", styles: { position: "relative" } });
		key("z", { ctrlKey: true });
		expect($("#p").hasAttribute("style")).toBe(false);
	});

	it("note: only its number is known to the page, and it survives its element", () => {
		press($("#p"));
		deliver({ type: "lax-mockup-order", order: "note", note: 7 });
		expect(state().selected!.note).toBe(7);
		key("Delete");
		expect(sent().edits).toMatchObject([{ kind: "note", note: 7, selector: "#p" }, { kind: "delete" }]);
	});

	it("order and resize: places, boxes and styles, one edit per element and kind", () => {
		const log = new Function("window", `${read("mockup-page-log.js")}\nreturn __laxMockupLog;`)(window)((el: Element) => `${el.localName}[${el.textContent}]`) as Log;
		const [one, two, three] = document.querySelectorAll("li");
		const list = $("ul");
		log.reorder(one, list, three);
		log.reorder(one, list, null);
		const from = log.start(two);
		two.style.width = "50px";
		log.styled(from, "resize");
		expect([...list.children]).toEqual([two, three, one]);
		expect(log.edits()).toMatchObject([
			{ kind: "move", by: "order", before: { index: 1, of: 3 }, after: { index: 3, of: 3 } },
			{ kind: "resize", styles: { width: "50px" } },
		]);
		while (log.undo());
		expect([...list.children]).toEqual([one, two, three]);
		expect(two.hasAttribute("style")).toBe(false);
		expect(log.edits()).toEqual([]);
		while (log.redo());
		expect([...list.children]).toEqual([two, three, one]);
		expect(two.style.width).toBe("50px");
	});

	it("an element renamed by a later edit is also named as it is in the saved page", () => {
		const [first, second] = document.querySelectorAll("li");
		press(second);
		deliver({ type: "lax-mockup-order", order: "note", note: 1 });
		press(first);
		key("Delete");
		const note = sent().edits.find((e) => e.kind === "note")!;
		expect(note.now).toBeTruthy();
		expect(note.now).not.toBe(note.selector);
		expect(document.querySelector(note.now!)).toBe(second);
	});
});

describe("undo and redo", () => {
	it("walk back through edits of different kinds and forward again, to the same nodes", () => {
		const bold = $("#p b");
		$("#p").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
		$("#p").textContent = "Plain";
		$("#p").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		press(document.querySelectorAll("li")[0]);
		key("Delete");
		expect(state()).toMatchObject({ count: 2, canUndo: true, canRedo: false });
		deliver({ type: "lax-mockup-order", order: "undo" });
		deliver({ type: "lax-mockup-order", order: "undo" });
		expect(document.querySelectorAll("li")).toHaveLength(3);
		expect($("#p b")).toBe(bold);
		expect(state()).toMatchObject({ count: 0, canUndo: false, canRedo: true });
		deliver({ type: "lax-mockup-order", order: "redo" });
		expect($("#p").textContent).toBe("Plain");
		// A new edit leaves nothing to redo.
		press(document.querySelectorAll("li")[1]);
		key("Delete");
		expect(state().canRedo).toBe(false);
	});
});

describe("the document that is sent", () => {
	it("holds the edits and nothing of the server's or the editor's", () => {
		const token = document.createElement("script");
		token.textContent = 'window.__LAX_CONNECTOR_TOKEN__="planted-token";';
		document.head.prepend(token);
		press($("#p"));
		key("ArrowDown");
		key("z", { ctrlKey: true });
		$("#p").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
		const { html, nonce } = sent(); // saved mid-typing
		expect(nonce).toBe("n1");
		expect(html).toMatch(/^<!DOCTYPE html>\n<html/);
		expect(html).toContain('name="lax-mockup"');
		expect(html).toContain('<p id="p">Hello <b>big</b> world</p>');
		expect(html).not.toMatch(/planted-token|<script|overlay|contenteditable|style=/);
	});

	it("neither injected file can close its own script tag", () => {
		for (const file of ["mockup-page-log.js", "mockup-page-edit.js"]) expect(read(file), file).not.toMatch(/<\/script/i);
	});
});

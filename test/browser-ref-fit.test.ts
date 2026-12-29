// @vitest-environment happy-dom
/**
 * An action by ref is for the control the ref was given for, or for none
 * (src/browser/ref-fit.ts), in both browsers, against a real DOM. The snapshot,
 * the in-app script and external Chrome's search are the real ones; the page
 * around them is this document. happy-dom draws nothing and reads no address, so
 * every element gets a line of its own and addresses are read here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/browser/stability.js", () => ({ waitForStability: async () => {} }));
import type { Page } from "playwright";
import { clickByText, clickRef } from "../src/browser/actions.js";
import { clickRefOn } from "../src/browser/interactions.js";
import { resolutionScript, textSearchScript } from "../src/browser/in-app-resolve-scripts.js";
import { ObservationRegistry, type DurableRef } from "../src/browser/observation.js";
import { controlOfRef } from "../src/browser/ref-control.js";
import { kindSelector } from "../src/browser/ref-fit.js";
import { approvedAsNamed, runAsPressingCall } from "../src/browser/single-press.js";
import { exactUnusable, unsureOf } from "../src/browser/text-match.js";

const LINE = 30;
const lineOf = (el: Element) => [...el.ownerDocument.querySelectorAll("*")].indexOf(el) * LINE;
const box = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, x: left, y: top, right: left + width, bottom: top + height }) as DOMRect;

/** Reads the addresses extract-address.ts writes: steps from an id, from the root, or from anywhere. */
function addressed(doc: Document, path: string): Element[] {
	const id = /^\/\/\*\[@id="([^"]+)"\](?:\/(.*))?$/.exec(path);
	const steps = (id ? id[2] ?? "" : path.replace(/^\/+/, "")).split("/").filter(Boolean);
	const child = (from: Element | Document, step: string) => {
		const [, tag, n] = /^(\w+)\[(\d+)\]$/.exec(step) ?? [];
		return [...from.children].filter((c) => c.tagName.toLowerCase() === tag)[Number(n) - 1];
	};
	const starts: Array<Element | Document> = id ? [doc.getElementById(id[1])!].filter(Boolean) : path.startsWith("//") ? [doc, ...doc.querySelectorAll("*")] : [doc];
	return starts.map((start) => steps.reduce<Element | Document | undefined>((at, step) => at && child(at, step), start)).filter((el): el is Element => !!el && el !== (doc as unknown));
}

function prepare(doc: Document) {
	Object.assign(doc, {
		evaluate: (path: string) => { const found = addressed(doc, path); return { snapshotLength: found.length, snapshotItem: (i: number) => found[i], singleNodeValue: found[0] ?? null }; },
		elementFromPoint: (_x: number, y: number) => doc.querySelectorAll("*")[Math.floor(y / LINE)] ?? null,
	});
	Object.defineProperty(doc.documentElement, "clientWidth", { value: 1000, configurable: true });
	Object.defineProperty(doc.documentElement, "clientHeight", { value: 100_000, configurable: true });
}

/** External Chrome's side of the page, over a document. */
function pageOver(doc: Document): Page {
	const found = (els: Element[]) => ({
		count: async () => els.length,
		evaluateAll: async (fn: (els: Element[], arg: unknown) => unknown, arg: unknown) => fn(els, arg),
		nth: (i: number) => ({
			boundingBox: async () => els[i].getBoundingClientRect(),
			elementHandle: async () => ({
				el: els[i], boundingBox: async () => els[i].getBoundingClientRect(), scrollIntoViewIfNeeded: async () => {},
				click: async () => { clicked = els[i]; }, contentFrame: async () => pageOver((els[i] as HTMLIFrameElement).contentDocument!),
			}),
		}),
	});
	const all = (sel: string) => (sel.startsWith("xpath=") ? addressed(doc, sel.slice(6)) : [...doc.querySelectorAll(sel)]);
	const textOf = (el: Element) => el.textContent ?? "";
	return {
		url: () => "https://shop.example/", title: async () => "", viewportSize: () => ({ width: 1000, height: 100_000 }), frames: () => [], mainFrame: () => null, waitForTimeout: async () => {},
		evaluate: async (script: string) => new Function(`return ${script}`)(),
		locator: (sel: string) => found(all(sel)),
		getByRole: (role: string, { name }: { name?: RegExp } = {}) => found(all(kindSelector(role)).filter((el) => !name || name.test(el.getAttribute("aria-label") ?? textOf(el)))),
		getByText: (form: RegExp) => found([...doc.body.querySelectorAll("*")].filter((el) => form.test(textOf(el)) && ![...el.children].some((c) => form.test(textOf(c))))),
	} as unknown as Page;
}
let clicked: Element | null = null;

const reads = (el: Element | null | undefined) => (el ? el.id || (el.textContent ?? "").trim() : null);
type Found = { is: string | null; now?: string };
const ENGINES: Record<string, (ref: DurableRef) => Promise<Found>> = {
	"the in-app browser": async (ref) => {
		for (const doc of [document, ...[...document.querySelectorAll("iframe")].map((f) => f.contentDocument!)]) for (const el of doc.querySelectorAll("[data-lax-ref]")) el.removeAttribute("data-lax-ref");
		const out = new Function(`return ${resolutionScript(ref, "click", 7)}`)() as { found: boolean; now?: string };
		const docs = [document, ...[...document.querySelectorAll("iframe")].map((f) => f.contentDocument!)];
		return { is: out.found ? reads(docs.map((d) => d.querySelector('[data-lax-ref="7"]')).find(Boolean)) : null, now: out.now };
	},
	"external Chrome": async (ref) => {
		const out = await controlOfRef(pageOver(document), ref);
		return "why" in out ? { is: null } : { is: reads((out.control as unknown as { el: Element }).el), now: out.now };
	},
};

beforeEach(() => {
	clicked = null;
	document.body.innerHTML = "";
	prepare(document);
	Element.prototype.getBoundingClientRect = function (this: Element) { return this.closest(".off") ? box(-900, lineOf(this), 200, 20) : this.matches(".tiny") ? box(0, lineOf(this), 1, 1) : box(0, lineOf(this), 200, 20); };
	Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
	Element.prototype.scrollIntoView = () => {};
});

const TITLE = "A very long article title about how to choose the right presents for family and friends this winter";

describe.each(Object.keys(ENGINES))("in %s a ref's control is", (engine) => {
	/** Lists the page, takes the ref `pick` names, changes the page, and looks for the ref again. */
	async function find(html: string, pick: (r: DurableRef) => boolean, change?: () => void): Promise<Found> {
		document.body.innerHTML = html;
		const { currentRefs } = await new ObservationRegistry().observe(pageOver(document));
		const ref = currentRefs.find(pick);
		expect(ref).toBeDefined();
		change?.();
		return ENGINES[engine](ref!);
	}
	const named = (name: string) => (r: DurableRef) => r.name.startsWith(name);
	const at = (part: string) => (r: DurableRef) => r.xpath.includes(part);
	const rewrite = (sel: string, text: string) => () => { document.querySelector(sel)!.textContent = text; };

	describe("never one that only has its words", () => {
		it.each([
			["as part of its text", `<a href="/d" id="del">Delete: ${TITLE}</a>`],
			["as part of its label", `<a href="/d" id="del" aria-label="Delete ${TITLE}">x</a>`],
		])("%s, when the listed name was cut", async (_how, del) => {
			expect((await find(`<ul><li>${del}</li></ul><p><a href="/a" id="open">${TITLE}</a></p>`, named("A very"))).is).toBe("open");
		});

		it("or the same beginning of a longer name", async () => {
			const html = `<ul><li><a href="/1">${TITLE}, part one</a></li></ul><p><a href="/2">${TITLE}, part two</a></p>`;
			expect((await find(html, at("/p["))).is).toMatch(/part two$/);
			expect((await find(html, at("/li["))).is).toMatch(/part one$/);
		});

		it("when the control itself is gone", async () => {
			expect((await find(`<button id="del">Delete Save</button><button id="save">Save</button>`, (r) => r.name === "Save", () => document.getElementById("save")!.remove())).is).toBeNull();
		});

		it("or its whole name on another kind of control", async () => {
			expect((await find(`<button id="b">Delete</button><a href="/x" id="a">Delete</a>`, (r) => r.role === "button", () => document.getElementById("b")!.remove())).is).toBeNull();
		});
	});

	describe("told from others of its name", () => {
		const TWO = `<div><button id="" class="a">Delete</button></div><p><button>Delete</button></p>`;
		it("by its address", async () => {
			document.body.innerHTML = TWO;
			const second = await find(TWO, at("/p["), () => { document.querySelector("p button")!.id = "second"; });
			expect(second.is).toBe("second");
		});
		it("by its place, when its address fits several", async () => {
			const deep = (inner: string) => `${"<div>".repeat(14)}${inner}${"</div>".repeat(14)}`;
			const html = deep(`<h2><button>Go</button></h2>`) + deep(`<h3><button>Go</button></h3>`);
			expect((await find(html, at("/h3["), () => { document.querySelector("h3 button")!.id = "second"; })).is).toBe("second");
		});
		it("and is none of them when the page has moved", async () => {
			expect((await find(TWO, at("/p["), () => { document.body.innerHTML = `<section><h1>News</h1><b>1</b><b>2</b><button>Delete</button></section><main><button>Delete</button></main>`; })).is).toBeNull();
		});
		it("and is not the one that is left when it is gone", async () => {
			expect((await find(`<div id="a"><button>Delete</button></div><p id="b"><button>Delete</button></p>`, at('"a"'), () => document.getElementById("a")!.remove())).is).toBeNull();
		});
	});

	describe("still found when it is called something else", () => {
		it.each([["counter", "Cart (2)", "Cart (3)"], ["mark", "Inbox", "● Inbox (1)"]])("a %s, by its address or its id", async (_what, was, now) => {
			for (const id of ["", ' id="c"']) {
				const found = await find(`<button${id}>${was}</button><button>Other</button>`, named(was), rewrite("button", now));
				expect(found).toEqual({ is: id ? "c" : now, now });
			}
		});
		it("but not under another name, however like it", async () => {
			for (const [was, now] of [["Save", "Saving"], ["Post", "Postpone"], ["Save", "Save as draft"]]) for (const id of ["", ' id="c"']) {
				expect((await find(`<button${id}>${was}</button><button>Other</button>`, named(was), rewrite("button", now))).is, `${was} ${now}`).toBeNull();
			}
		});
		it("but not under the name of another control of the list: the list has moved", async () => {
			expect((await find(`<ul><li><button>Open Alpha</button></li><li><button>Open Beta</button></li></ul>`, named("Open Alpha"), () => document.querySelector("li")!.remove())).is).toBeNull();
		});
		it("as the one control whose name begins with all of the listed one, at the end of a word", async () => {
			const later = async (...names: string[]) => find(`<div><button>Save</button></div>`, named("Save"), () => { document.body.innerHTML = `<section>${names.map((n) => `<p><button>${n}</button></p>`).join("")}</section>`; });
			expect(await later("Save (1)", "Cancel")).toEqual({ is: "Save (1)", now: "Save (1)" });
			expect((await later("Saved items")).is).toBeNull();
			expect((await later("Delete Save")).is).toBeNull();
			expect((await later("Save (1)", "Save (2)")).is).toBeNull();
		});
		it("but not as one that was listed beside it", async () => {
			expect((await find(`<div><button id="save">Save</button></div><p><button>Save as draft</button></p>`, (r) => r.name === "Save", () => document.getElementById("save")!.remove())).is).toBeNull();
		});
	});

	describe("the one that has its name, before one that has its id or its place", () => {
		const shop = (...items: string[]) => items.map((item, i) => `<p><button id="buy-${i}">Buy now: ${item}</button></p>`).join("");
		it("when the ids were numbered again for a new one on top", async () => {
			document.body.innerHTML = "";
			expect(await find(shop("Lamp", "Chair"), named("Buy now: Lamp"), () => { document.body.innerHTML = shop("TV", "Lamp", "Chair"); })).toEqual({ is: "buy-1", now: undefined });
		});
		it("when another took its id, or its place", async () => {
			for (const id of ["", ' id="go"']) {
				const found = await find(`<div><button${id}>Pay</button></div>`, named("Pay"), () => { document.body.innerHTML = `<div><button${id}>Close account</button></div><section><h3><button class="x">Pay</button></h3></section>`; });
				expect(found).toEqual({ is: "Pay", now: undefined });
			}
		});
		it("and none, when there are more of the name than there were and the address is gone", async () => {
			const two = `<div><button>Buy</button></div><div><b><button>Buy</button></b></div>`;
			expect((await find(two, at("/b["), () => document.body.insertAdjacentHTML("afterbegin", `<div><b><button>Buy</button></b></div>`))).is).toBeNull();
		});
	});

	describe("after a yes on a card never one that is called something else", () => {
		const approved = (html: string, name: string, change: () => void) =>
			runAsPressingCall(0, undefined, () => find(html, named(name), () => { approvedAsNamed(); change(); }));
		it.each([
			["with its id", `<button id="go">Pay</button>`, "Pay", `<p><button id="go">Close account</button></p>`],
			["at its address", `<div><button>Pay</button></div>`, "Pay", `<div><button>Close account</button></div>`],
			["that begins with its name", `<div><button>Pay</button></div>`, "Pay", `<p><b><button>Pay and subscribe</button></b></p>`],
			["even a counter", `<button id="c">Cart (2)</button>`, "Cart", `<button id="c">Cart (3)</button>`],
		])("%s", async (_what, html, name, after) => expect((await approved(html, name, () => { document.body.innerHTML = after; })).is).toBeNull());
		it("while the one that was approved is still found", async () => {
			expect((await approved(`<button>Pay</button>`, "Pay", () => { document.body.innerHTML = `<section><button id="x">Pay</button></section>`; })).is).toBe("x");
		});
	});

	describe("looked for in its own frame only", () => {
		function frames(...srcs: string[]) {
			document.body.innerHTML = srcs.map((src) => `<iframe${src ? ` src="${src}"` : ""}></iframe>`).join("");
			for (const [i, f] of [...document.querySelectorAll("iframe")].entries()) {
				const doc = document.implementation.createHTMLDocument("");
				doc.body.innerHTML = i % 2 ? `<p><a href="/x" id="in-${i}">Open</a></p>` : `<a href="/x" id="in-${i}">Open</a>`;
				prepare(doc);
				Object.defineProperty(f, "contentDocument", { value: doc });
				Object.defineProperty(doc, "defaultView", { value: { frameElement: f, getComputedStyle, CSS } });
				f.getBoundingClientRect = () => box(0, 10_000 * (i + 1), 900, 9_000);
			}
			(document as unknown as { elementFromPoint: unknown }).elementFromPoint = (_x: number, y: number) => document.querySelectorAll("iframe")[Math.floor(y / 10_000) - 1] ?? null;
		}
		async function second(srcs: string[], change?: () => void) {
			frames(...srcs);
			const ref = (await new ObservationRegistry().observe(pageOver(document))).currentRefs.find((r) => r.ids?.id === "in-1")!;
			change?.();
			// Without the id, which would tell them apart in any frame.
			for (const f of document.querySelectorAll("iframe")) for (const a of f.contentDocument!.querySelectorAll("a")) a.textContent = `Open`;
			return (await ENGINES[engine](Object.assign(ref, { ids: undefined }))).is;
		}
		it("with an address", async () => expect(await second(["about:blank#a", "about:blank#b"])).toBe("in-1"));
		it("without one, by its place among the others", async () => expect(await second(["", ""])).toBe("in-1"));
		it("sent elsewhere since", async () => expect(await second(["about:blank#a", "about:blank#b"], () => document.querySelectorAll("iframe")[1].setAttribute("src", "about:blank#c"))).toBe("in-1"));
		it("and nowhere when it is gone", async () => {
			expect(await second(["about:blank#a", "about:blank#b"], () => document.querySelectorAll("iframe")[1].remove())).toBeNull();
			expect(await second(["", ""], () => document.querySelectorAll("iframe")[1].remove())).toBeNull();
		});
	});
});

it("a covered control is not made up for with another of its name in the in-app browser", async () => {
	document.body.innerHTML = `<div><button id="x">Pay</button></div><p><button>Pay</button></p>`;
	const ref = (await new ObservationRegistry().observe(pageOver(document))).currentRefs.find((r) => r.ids?.id === "x")!;
	const veil = document.createElement("dialog");
	const seen = document.elementFromPoint.bind(document);
	document.elementFromPoint = (x, y) => (seen(x, y)?.id === "x" ? veil : seen(x, y));
	expect((await ENGINES["the in-app browser"](ref)).is).toBeNull();
});

it("a number is not given to another control of the name by a new look when several fit", async () => {
	const registry = new ObservationRegistry();
	document.body.innerHTML = `<div><button>Buy</button></div><div><b><button>Buy</button></b></div>`;
	const second = (await registry.observe(pageOver(document))).currentRefs[1];
	document.body.insertAdjacentHTML("afterbegin", `<div><b><button>Buy</button></b></div>`);
	const { ok, text } = await clickRefOn(pageOver(document), registry, second.id);
	expect([ok, clicked]).toEqual([false, null]);
	expect(text).toContain("3 controls are called that and nothing tells them apart");
});

describe("a click by words takes", () => {
	const press = async (engine: string, html: string, words: string): Promise<{ took: string | null; said: string }> => {
		document.body.innerHTML = html;
		if (engine === "external Chrome") {
			clicked = null;
			const said = await clickByText(pageOver(document), words, 2_000).then(({ message }) => message, (e: Error) => e.message);
			return { took: reads(clicked), said };
		}
		const out = new Function(`return ${textSearchScript(words)}`)() as { found: boolean; y: number; name: string; names?: string[]; unusable?: string; longer?: string[] };
		const unsure = out.found ? unsureOf(words, out.names ?? []) : "";
		if (unsure) return { took: null, said: unsure };
		return { took: out.found ? reads(document.querySelectorAll("*")[Math.floor(out.y / LINE)]) : null, said: out.unusable ? exactUnusable(words, out.unusable, out.longer) : out.name };
	};
	const DRAFT = `<button>Save as draft</button>`;

	describe.each(Object.keys(ENGINES))("in %s", (engine) => {
		it.each([
			["the control called that, not one before it that has the words", `${DRAFT}<button>Save</button>`, "save", "Save"],
			["one drawn as a control, though not marked up as one", `<a href="/x">Save it later</a><div style="cursor:pointer">Save it</div>`, "Save it", "Save it"],
			["the button, not a heading of the same words", `<h2>Save</h2><button id="b">Save</button>`, "Save", "b"],
			["none of longer names, though one begins with the words", `<a href="/d">Delete: ${TITLE}</a><a href="/a" id="open">${TITLE}</a>`, TITLE.slice(0, 80).trim(), null],
			["none that only has them, when there is nothing nearer", `<a href="/d" id="d">Delete: invoice 12</a>`, "invoice 12", null],
			["one with only a counter beside them", `<button id="c">Checkout (2)</button>`, "Checkout", "c"],
			["one with only a mark beside them", `<button id="m">Save *</button>`, "Save", "m"],
			["the line they are, in a row that takes the click", `<div onclick="0" id="row"><p>Terms</p><p id="line">Archive</p></div>`, "Archive", "line"],
			["no button of which they are a line", `<button id="b"><b>Save</b> as draft</button>`, "Save", null],
		])("%s", async (_what, html, words, took) => expect((await press(engine, html, words)).took).toBe(took));

		it.each([
			["is in a drawer pushed off the screen", `<div style="position:fixed" class="off"><a href="#s">Settings</a></div>`, "it is shut away or off the screen"],
			["lies left of the page", `<a href="#s" class="off">Settings</a>`, "it is shut away or off the screen"],
			["is off", `<button disabled>Settings</button>`, "it is off"],
			["is a pixel in size", `<a href="#s" class="tiny">Settings</a>`, "it is only a pixel in size"],
		])("nothing when the control called that %s, and names the longer ones", async (_what, unusable, why) => {
			const longer = `<button>All settings</button><button>Settings &amp; privacy</button>`;
			for (const html of [`${unusable}${longer}`, `${longer}${unusable}`]) {
				const { took, said } = await press(engine, html, "Settings");
				expect(took).toBeNull();
				expect(said).toContain(`"Settings", but it cannot be pressed: ${why}. These have the words in a longer name: "Settings & privacy", "All settings".`);
			}
			expect((await press(engine, `${unusable}<button id="ok">Settings</button>`, "Settings")).took).toBe("ok");
		});

		it("one that is marked aria-disabled only where the click is sent all the same", async () => {
			const { took } = await press(engine, `<button aria-disabled="true">Continue</button>`, "Continue");
			expect(took).toBe(engine === "external Chrome" ? null : "Continue");
		});

		it("and says what it took when the words do not", async () => {
			expect((await press(engine, `<a href="/d">Delete: invoice 12</a>`, "invoice 12")).said).toContain("Delete: invoice 12");
		});
	});

	it("nothing else when the control called that is covered", async () => {
		document.body.innerHTML = `<button id="save">Save</button>${DRAFT}`;
		const seen = document.elementFromPoint.bind(document);
		document.elementFromPoint = (x, y) => (seen(x, y)?.id === "save" ? document.createElement("dialog") : seen(x, y));
		expect((new Function(`return ${textSearchScript("Save")}`)() as { found: boolean }).found).toBe(false);
	});
});

describe("a control the page replaces while external Chrome clicks it", () => {
	const GONE = new Error("elementHandle.click: Element is not attached to the DOM\nCall log:\n  - attempting click action");
	/** A page whose button is taken out `times` times before a click on it goes through. */
	async function click(times: number, standsStill = false) {
		document.body.innerHTML = `<button>Go</button>`;
		let clicks = 0;
		const page = pageOver(document) as unknown as { getByRole(role: string, of?: { name?: RegExp }): { nth(i: number): object }; mouse: unknown };
		const byRole = page.getByRole;
		page.mouse = { click: async () => { clicked = document.querySelector("button"); } };
		page.getByRole = (role, of) => {
			const found = byRole(role, of);
			return { ...found, nth: (i: number) => ({ ...found.nth(i), elementHandle: async () => ({ scrollIntoViewIfNeeded: async () => {}, evaluate: async () => (standsStill ? { x: 1, y: 1 } : { by: "", gone: true }), click: async () => { if (++clicks <= times) throw GONE; clicked = document.querySelector("button"); } }) }) };
		};
		const registry = new ObservationRegistry();
		const [ref] = (await registry.observe(pageOver(document))).currentRefs;
		const result = await runAsPressingCall(6_000, undefined, () => clickRef(page as unknown as Page, registry, ref.id));
		return { pressed: clicked !== null, clicks, ...result };
	}
	it("is found again and pressed once", async () => expect(await click(2)).toMatchObject({ pressed: true, clicks: 3, ok: true, via: "role" }));
	it("is pressed at its point when no element stands long enough", async () => expect(await click(Infinity, true)).toMatchObject({ pressed: true, clicks: 3, ok: true, via: "coords" }));
	it("is said to have been replaced when the time runs out", async () => {
		const result = await click(Infinity);
		expect(result).toMatchObject({ pressed: false, ok: false });
		expect(result.message).toContain("It was replaced each time before it could be pressed");
	});
});

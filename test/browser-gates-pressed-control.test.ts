// @vitest-environment happy-dom
/**
 * What the browser tool asks before a press goes by the control the press takes,
 * not only by the agent's words (src/tools/browser-tools/pressed-control.ts):
 * "click invoice 12" presses "Delete: invoice 12". The tool, its gates and both
 * browser backends are real; the page is this document, and a press is noted
 * instead of made. happy-dom draws nothing, so every element gets its own line.
 * The mouse goes to a line, and the look at what lies there right before a press
 * (src/browser/isolated-read.ts) reads that line; the real one is held to real
 * pages in browser-money-press.test.ts and browser-press-join.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const LINE = 30;
const seam = vi.hoisted(() => ({ manager: null as unknown, cards: [] as Array<{ toolName: string; context: string }>, yes: true, pressed: [] as string[], onAsk: null as null | (() => void), onLook: null as null | ((nth: number) => void), looks: 0, mouse: 0, facts: null as null | ((el: Element) => { name: string }) }));
const at = (y: number): Element | null => document.querySelectorAll("*")[Math.floor(y / LINE)] ?? null;
const press = (el: Element | null) => { seam.pressed.push((el?.textContent ?? "").replace(/\s+/g, " ").trim()); };

vi.mock("../src/browser/stability.js", () => ({ waitForStability: async () => { seam.onLook?.(++seam.looks); } }));
vi.mock("../src/browser/bridge-client.js", async (original) => ({
	...(await original() as object),
	browserExec: async (_view: string, script: string) => new Function(`return ${script}`)(),
	browserInput: async (_view: string, event: { type: string; y: number }) => { if (event.type === "mouseDown") press(at(event.y)); },
	browserLifecycle: async () => ({ ping: {} }),
}));
vi.mock("../src/browser/isolated-read.js", async (original) => {
	const look = async (_tab: unknown, script: string) => {
		const [, y] = /lx = [\d.]+, ly = ([\d.]+)/.exec(script) ?? [];
		if (y === undefined) throw new Error("not a press at a point");
		const hit = at(Number(y));
		const el = hit?.closest("button,a,input") ?? hit;
		const control = el && seam.facts!(el);
		return {
			url: "https://shop.example/a", card: { field: document.querySelector('[autocomplete^="cc-"]') !== null, number: false, expiry: false, code: false }, frames: [], unread: [],
			inFrame: false, pressedFrame: "", frameRead: false, inert: false, link: false, ownForm: false, opens: false, wallet: false, formTo: "",
			label: control?.name ?? "", names: control ? [control.name] : [], tag: el?.tagName ?? "", ident: [el?.id, el?.getAttribute("name")].filter(Boolean).join(" "), controls: control ? [control] : [],
		};
	};
	return { ...(await original() as object), readPage: look, readView: look, tabAddress: async () => "https://shop.example/a", tabSteps: async () => [] };
});
vi.mock("../src/browser/index.js", () => ({
	getBrowserManager: () => seam.manager, closeBrowser: vi.fn(), withBrowserLock: (_sid: string, fn: () => Promise<unknown>) => fn(),
	resetWedgedBrowser: vi.fn(async () => "cdp-reset"), BrowserWedgeError: class BrowserWedgeError extends Error {},
}));
vi.mock("../src/approval-manager.js", () => ({ getApprovalManager: () => ({ requestApprovalDetailed: async (card: { toolName: string; context: string }) => { seam.cards.push(card); seam.onAsk?.(); return { approved: seam.yes }; } }) }));

import type { Page } from "playwright";
import { FACTS_HELPERS } from "../src/browser/control-facts.js";
import { ElectronInAppBackend } from "../src/browser/in-app-backend.js";
import { BrowserManager } from "../src/browser/manager.js";
import { ObservationRegistry } from "../src/browser/observation.js";
import { _resetPressGuardForTest } from "../src/browser/press-guard.js";
import { kindSelector } from "../src/browser/ref-fit.js";
import { AGENT_CHAT, bindTestAgent } from "../src/tools/browser-tools/agent-binding.test-helper.js";
import { createBrowserTools } from "../src/tools/browser-tools/index.js";
import { lastWords } from "../src/tools/browser-tools/pressed-control.js";
import { _resetPurchaseGuardForTest } from "../src/tools/browser-tools/purchase-guard.js";

const URL = "https://shop.example/a";
seam.facts = new Function("el", `${FACTS_HELPERS}; return factsOf(el);`) as (el: Element) => { name: string };
const said = (el: Element) => el.getAttribute("aria-label") ?? el.textContent ?? "";
function driverPage(): Page {
	const found = (els: Element[]): Record<string, unknown> => ({
		count: async () => els.length, evaluateAll: async (fn: (els: Element[], of: unknown) => unknown, of: unknown) => fn(els, of),
		first: () => ({ ...handle(els[0]), elementHandle: async () => handle(els[0]) }), nth: (i: number) => ({ ...handle(els[i]), elementHandle: async () => handle(els[i]) }),
	});
	const handle = (el: Element) => ({ evaluate: async (fn: (el: Element) => unknown) => fn(el), boundingBox: async () => el.getBoundingClientRect(), scrollIntoViewIfNeeded: async () => {}, click: async () => press(el), waitForElementState: async () => {}, hover: async () => {} });
	return {
		url: () => URL, title: async () => "", isClosed: () => false, viewportSize: () => ({ width: 1000, height: 9000 }), frames: () => [], mainFrame: () => null, waitForTimeout: async () => {}, waitForSelector: async () => { seam.onLook?.(2); },
		mouse: { move: async (_x: number, y: number) => { seam.mouse = y; }, down: async () => press(at(seam.mouse)), up: async () => {} },
		evaluate: async (script: string) => new Function(`return ${script}`)(), click: async (selector: string) => press(document.querySelector(selector)),
		locator: (selector: string) => found(selector.startsWith("xpath=") ? [] : [...document.querySelectorAll(selector)]),
		getByRole: (role: string, { name }: { name?: RegExp } = {}) => found([...document.querySelectorAll(kindSelector(role))].filter((el) => !name || name.test(said(el)))),
		getByText: (form: RegExp) => found([...document.body.querySelectorAll("*")].filter((el) => form.test(el.textContent ?? "") && ![...el.children].some((c) => form.test(c.textContent ?? "")))),
	} as unknown as Page;
}
const BROWSERS: Record<string, () => unknown> = {
	"external Chrome": () => { const page = driverPage(); return Object.assign(Object.create(BrowserManager.prototype) as object, { registry: new ObservationRegistry(), page, getPage: async () => page, pressPage: async () => page, getCurrentUrl: () => URL, fingerprint: async () => "" }); },
	"the in-app browser": () => {
		const registry = new ObservationRegistry(), page = driverPage();
		const own = { viewId: "v", page, state: { url: URL }, activeTab: { registry }, ensureView: async () => {}, getCurrentUrl: () => URL, fingerprint: async () => "", observe: () => registry.observe(page), snapshot: async () => ObservationRegistry.format(await registry.observe(page)) };
		return Object.create(ElectronInAppBackend.prototype, Object.fromEntries(Object.entries(own).map(([k, value]) => [k, { value }]))) as unknown;
	},
};

let release: () => void;
beforeEach(() => {
	release = bindTestAgent({ freed: [], trusted: false });
	_resetPurchaseGuardForTest();
	_resetPressGuardForTest();
	Object.assign(seam, { yes: true, onAsk: null, onLook: null });
	Object.assign(document, { elementFromPoint: (_x: number, y: number) => at(y) });
	Object.defineProperty(document.documentElement, "clientWidth", { value: 1000, configurable: true });
	Object.defineProperty(document.documentElement, "clientHeight", { value: 9000, configurable: true });
	Element.prototype.getBoundingClientRect = function (this: Element) { const top = [...document.querySelectorAll("*")].indexOf(this) * LINE; return { x: 0, y: top, left: 0, top, width: 200, height: 20, right: 200, bottom: top + 20 } as DOMRect; };
	Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
	Element.prototype.scrollIntoView = () => {};
});
afterEach(() => release());

const TITLE = "A very long article title about how to choose the right presents for family and friends this winter, with";
const CARD_FIELD = `<input autocomplete="cc-number" aria-label="Card number" style="visibility:visible">`;
type Press = Record<string, unknown>;
const words = (text: string): Press => ({ action: "click_text", text });
const act = (text: string): Press => ({ action: "act", text });
const selector = (sel: string): Press => ({ action: "click", selector: sel });
const LISTED: Press = { action: "click", ref: "the control" };

describe.each(Object.keys(BROWSERS))("in %s", (browser) => {
	/** One call on a fresh page: which cards came, and what was pressed. */
	async function call(html: string, args: Press, sessionId: string) {
		document.body.innerHTML = html;
		document.documentElement.lang = "en";
		seam.manager = BROWSERS[browser]();
		seam.cards = [];
		seam.pressed = [];
		seam.looks = 0;
		const ref = args.ref === undefined ? {} : { ref: (await (seam.manager as BrowserManager).observe()).currentRefs.find((r) => r.tag === "BUTTON" || r.tag === "A")!.id };
		const result = await createBrowserTools(() => sessionId)[0].execute({ ...args, ...ref, _sessionId: sessionId, _onEvent: () => {} });
		return { cards: seam.cards.map((card) => card.toolName.replace("browser.", "")).join(" "), pressed: seam.pressed, said: seam.cards.map((card) => card.context).join("\n"), result };
	}
	const main = async (html: string, args: Press) => (await call(html, args, "chat-main")).cards;
	const agent = async (html: string, args: Press) => (await call(html, args, AGENT_CHAT)).cards;

	it.each([
		["Delete: invoice 12", "invoice 12", "agent_commit"], ["Pay invoice 12", "invoice 12", "pay"], ["Send to all", "all", "agent_commit"], ["Publish draft", "draft", "agent_commit"],
		["Open invoice 12", "invoice 12", ""], ["Your order history", "history", ""],
	])("a personal agent asks for %j pressed by a part of its name, and by those words alone nothing is pressed", async (name, part, card) => {
		const html = `<button class="b">${name}</button>`;
		expect(await call(html, words(part), AGENT_CHAT)).toMatchObject({ cards: "", pressed: [], result: { isError: true } });
		for (const args of [words(name), act(`click ${part}`), selector(".b"), LISTED]) expect(await agent(html, args), JSON.stringify(args)).toBe(card);
	});

	it("goes by the control for a form only when it is clicked by text or by ref", async () => {
		const html = `<button class="b">Accept all cookies</button>`;
		expect([await agent(html, words("Accept all cookies")), await agent(html, LISTED), await agent(html, act("click all cookies")), await agent(html, selector(".b"))]).toEqual(["agent_commit", "agent_commit", "", ""]);
	});

	it.each([
		["Buy now", "now", ""], ["Pay $12.00", "12.00", ""], ["Place your order", "your order", ""], ["Continue", "Continue", ` id="placeYourOrder1"`],
	])("the main chat gets the order card for %j pressed by %j", async (name, part, attrs) => {
		const html = `${CARD_FIELD}<button class="b"${attrs}>${name}</button>`;
		if (part !== name) expect(await call(html, words(part), "chat-main")).toMatchObject({ cards: "", pressed: [] });
		for (const args of [words(name), act(`click ${part}`), LISTED]) expect(await main(html, args), JSON.stringify(args)).toBe("place_order");
		// By a selector too: one its name does not tell is known by its id at the press.
		expect(await main(html, selector(".b"))).toBe("place_order");
	});

	it.each(["Your order history", "Delete: invoice 12", "Pay invoice 12", "Buy it for a friend", "Delete filters"])("and none for %j, as by ref: where the page takes a card it is asked about as a press that can pay", async (name) => {
		for (const args of [words(name), act(`click ${name.split(" ").slice(-2).join(" ")}`), selector(".b"), LISTED]) {
			expect(await main(`<button class="b">${name}</button>`, args), JSON.stringify(args)).toBe("");
			_resetPressGuardForTest();
			expect(await main(`${CARD_FIELD}<button class="b">${name}</button>`, args), JSON.stringify(args)).toBe("pay");
			_resetPressGuardForTest();
		}
		// The last word alone says as much, but for "12": the tool looks for no word that short, so it presses nothing and asks nothing.
		const last = act(`click ${name.split(" ").pop()}`), tooShort = name.endsWith("12");
		for (const [html, card] of [[`<button class="b">${name}</button>`, ""], [`${CARD_FIELD}<button class="b">${name}</button>`, "pay"]]) {
			expect(await call(html, last, "chat-main"), JSON.stringify(last)).toMatchObject(tooShort ? { cards: "", pressed: [], result: { isError: true } } : { cards: card, pressed: [name] });
			_resetPressGuardForTest();
		}
	});

	it("reads the last words of a name the list cuts, on a control that does something", async () => {
		const remove = await call(`<button>${TITLE} a card. Delete</button>`, LISTED, AGENT_CHAT);
		expect(remove.cards).toBe("agent_commit");
		expect(remove.said).toMatch(/Press "A very long .* … .* a card\. Delete" on shop\.example\. This would delete something/);
		expect(await main(`<button>${TITLE} ribbon Buy now</button>`, LISTED)).toBe("place_order");
		expect(await agent(`<button>${TITLE} ribbon Delete it later</button>`, LISTED)).toBe("");
		expect(await agent(`<a href="/x">${TITLE} a word on what to buy</a>`, LISTED)).toBe("");
	});

	it.each([
		["a tile", `<div onclick="open()" style="cursor:pointer"><h3>${TITLE} cord</h3> <span>Buy now</span></div>`],
		["a card with a button in it", `<a href="/x" onclick="go()"><h3>${TITLE} cord</h3> <button>Buy now</button></a>`],
		["a row", `<div style="cursor:pointer"><b>Ann</b> ${TITLE} cord <span>Delete</span></div>`],
		["a headline that is followed", `<a href="/x" onclick="track()">${TITLE} cord: why you should buy now</a>`],
		["a button around a heading", `<button><h3>${TITLE} cord</h3> Buy now</button>`],
	])("does not take the end of %s for what it does", async (_what, html) => {
		document.body.innerHTML = html;
		seam.manager = BROWSERS[browser]();
		const [ref] = (await (seam.manager as BrowserManager).observe()).currentRefs;
		for (const sessionId of ["chat-main", AGENT_CHAT]) {
			seam.cards = [];
			await createBrowserTools(() => sessionId)[0].execute({ action: "click", ref: ref.id, _sessionId: sessionId, _onEvent: () => {} });
			expect(seam.cards).toEqual([]);
			expect((await call(html, words("a very long article"), sessionId)).cards).toBe("");
		}
	});

	describe("a control that came after the gates looked", () => {
		const comes = (html: string) => { seam.onLook = (nth) => { if (nth === 2) document.body.innerHTML = html; }; };
		const WAYS: Array<[string, Press]> = [["by text", words("Delete: invoice 12")], ["by act", act("click invoice 12")], ...(browser === "external Chrome" ? [["by selector", selector(".b")] as [string, Press]] : [])];

		it.each(WAYS)("is not pressed when it would be asked about: %s", async (_way, args) => {
			// Those words say themselves that it deletes: by text it is asked about before.
			for (const before of _way === "by text" ? [] : [`<p>Loading</p>`, `<button class="b">Open invoice 12</button>`]) {
				comes(`<button class="b">Delete: invoice 12</button>`);
				const { cards, pressed, result } = await call(before, args, AGENT_CHAT);
				expect([cards, pressed, result.isError]).toEqual(["", [], true]);
				expect(String(result.content)).toContain('this would press "Delete: invoice 12", which was not there');
			}
			// Called again, it is there, and the user is asked.
			seam.onLook = null;
			expect(await call(`<button class="b">Delete: invoice 12</button>`, args, AGENT_CHAT)).toMatchObject({ cards: "agent_commit", pressed: ["Delete: invoice 12"] });
		});

		it.each(WAYS)("is pressed as ever when it would not: %s", async (_way, args) => {
			comes(`<button class="b">Show invoice 12</button>`);
			expect(await call(`<p>Loading</p>`, _way === "by text" ? words("Show invoice 12") : args, AGENT_CHAT)).toMatchObject({ cards: "", pressed: ["Show invoice 12"] });
			comes(`<button class="b">Delete: invoice 12</button>`);
			expect(await call(`<p>Loading</p>`, args, "chat-main")).toMatchObject({ cards: "", pressed: ["Delete: invoice 12"] });
		});

		it("holds an order button in the main chat, and one the app cannot read for an agent", async () => {
			comes(`<button aria-label="Place your order">Finish</button>`);
			seam.yes = false;
			expect(await call(`<p>Loading</p>`, words("Finish"), "chat-main")).toMatchObject({ cards: "place_order", pressed: [], said: expect.stringContaining('press "Place your order"') });
			seam.yes = true;
			comes(`<button aria-label="Удалить">x12</button>`);
			expect(await call(`<p>Loading</p>`, words("x12"), AGENT_CHAT)).toMatchObject({ cards: "", pressed: [] });
		});
	});

	it("leaves the page where it was until the user is asked", async () => {
		Element.prototype.scrollIntoView = () => { document.documentElement.scrollTop = 500; };
		document.documentElement.scrollTop = 40;
		let atCard = -1;
		seam.onAsk = () => { atCard = document.documentElement.scrollTop; };
		expect((await call(`<button>Buy now</button>`, words("Buy now"), "chat-main")).pressed).toEqual(["Buy now"]);
		expect(atCard).toBe(40);
	});

	it("does not take the end of a long name by selector, where what the button holds is not known", async () => {
		const html = `<button class="b"><h3>${TITLE} cord</h3> <b>Buy now</b></button>`;
		for (const args of [selector(".b"), LISTED]) {
			expect(await main(html, args), JSON.stringify(args)).toBe("");
			// Where the page takes a card it can pay like any other button there, and is still no order.
			expect(await main(`${CARD_FIELD}${html}`, args), JSON.stringify(args)).toBe("pay");
			_resetPressGuardForTest();
		}
	});

	it("shows the agent the list as before", async () => {
		document.body.innerHTML = `<button>${TITLE} Delete</button>`;
		seam.manager = BROWSERS[browser]();
		const listed = String((await createBrowserTools(() => "chat-main")[0].execute({ action: "snapshot", _sessionId: "chat-main" })).content);
		expect(listed).toContain(TITLE.slice(0, 80).trim());
		expect(listed).not.toContain("with Delete");
	});

	it("presses nothing on a no", async () => {
		seam.yes = false;
		expect((await call(`<button>Delete: invoice 12</button>`, words("Delete: invoice 12"), AGENT_CHAT)).pressed).toEqual([]);
		expect((await call(`<button>Buy now</button>`, words("Buy now"), "chat-main")).pressed).toEqual([]);
	});

	it.each([["by text", words("Delete: invoice 12")], ["by act", act("click invoice 12")], ["by selector", selector(".b")], ["by ref", LISTED]])("presses only what the yes was for when the page changed meanwhile: %s", async (_way, args) => {
		const html = (name: string) => `<div><button class="b">${name}</button></div>`;
		seam.onAsk = () => { document.body.innerHTML = html("Delete all but invoice 12"); };
		const changed = await call(html("Delete: invoice 12"), args, AGENT_CHAT);
		expect([changed.cards, changed.pressed, changed.result.isError]).toEqual(["agent_commit", [], true]);
		expect(String(changed.result.content)).toContain(args === LISTED ? "" : _way === "by text" ? 'no clickable element matching text "Delete: invoice 12"' : 'since the user approved pressing "Delete: invoice 12"');
		seam.onAsk = () => { document.body.innerHTML = `<section><h2>Invoices</h2>${html("Delete: invoice 12")}</section>`; };
		expect((await call(html("Delete: invoice 12"), args, AGENT_CHAT)).pressed).toEqual(["Delete: invoice 12"]);
	});

	it("binds an order the words named to the button they found", async () => {
		// The yes is to "Buy now"; what stands there by then is a card of its own, and a no presses nothing.
		seam.onAsk = () => { document.body.innerHTML = `<button>Buy now and subscribe</button>`; seam.yes = seam.cards.length === 1; };
		expect(await call(`<button>Buy now</button>`, words("Buy now"), "chat-main")).toMatchObject({ cards: "place_order place_order", pressed: [], said: expect.stringContaining('press "Buy now and subscribe"') });
	});

	it("presses the very control it asked about", async () => {
		const html = `<h2>Pay invoice 12</h2><button>Open invoice 123</button><button>invoice 12: open</button><button>Delete: invoice 12</button>`;
		expect(await call(html, words("invoice 12"), AGENT_CHAT)).toMatchObject({ cards: "", pressed: [] });
		expect(await call(html, words("invoice 12: open"), AGENT_CHAT)).toMatchObject({ cards: "", pressed: ["invoice 12: open"] });
		expect(await call(html, words("Delete: invoice 12"), AGENT_CHAT)).toMatchObject({ cards: "agent_commit", pressed: ["Delete: invoice 12"], said: expect.stringContaining('Press "Delete: invoice 12"') });
	});

	it("judges the words when the search finds nothing, as before", async () => {
		expect(await agent(`<p>Nothing here</p>`, words("Delete invoice"))).toBe("agent_commit");
		expect(await main(`<p>Nothing here</p>`, words("Buy now"))).toBe("place_order");
		expect(await agent(`<p>Nothing here</p>`, words("invoice 12"))).toBe("");
	});
});

describe("the last words of a cut name", () => {
	const DELETE = /^(?:delete|remove)\b/i;
	const control = (end: string) => ({ name: TITLE.slice(0, 80), wholeName: `${TITLE} ${end}`, tag: "BUTTON", type: "", role: "button" });
	it.each([["Delete", true], ["delete →", true], ["Delete it", false], ["Undelete", false], ["to delete", true]])("%j: %s", (end, counts) => expect(lastWords(control(end), DELETE)).toBe(counts));
	it("count only when the list cut the name", () => {
		expect(lastWords({ ...control("Delete"), name: "Invoice Delete", wholeName: undefined }, DELETE)).toBe(false);
	});
});

describe("with a dialog open the in-app browser asks about the control it presses, not the one behind", () => {
	const behind = (name: string, front: string) => `<button class="behind">${name}</button><div role="dialog"><button>${front}</button></div>`;
	async function press(html: string, text: string, sessionId: string) {
		document.body.innerHTML = html;
		const seen = (y: number) => { const el = at(y); return el?.matches(".behind") ? document.querySelector("[role=dialog]") : el; };
		Object.assign(document, { elementFromPoint: (_x: number, y: number) => seen(y) });
		seam.manager = BROWSERS["the in-app browser"]();
		const calls: string[] = [];
		for (let i = 0; i < 2; i++) {
			Object.assign(seam, { cards: [], pressed: [] });
			await createBrowserTools(() => sessionId)[0].execute({ ...words(text), _sessionId: sessionId, _onEvent: () => {} });
			calls.push([...seam.cards.map((card) => /[Pp]ress "([^"]*)"/.exec(card.context)?.[1] ?? "?"), "pressed", ...seam.pressed].join(" "));
		}
		return calls;
	}
	it.each([
		["Open (1)", "Open (2)", "Open", "pressed Open (2)"],
		["Open invoice 12", "Delete invoice 12", "Delete invoice 12", "Delete invoice 12 pressed Delete invoice 12"],
		["Send (1)", "Send (2)", "Send", "Send pressed Send (2)"],
		["Delete", "Delete", "Delete", "Delete pressed Delete"],
	])("behind %j, in front %j", async (back, front, text, call) => expect(await press(behind(back, front), text, AGENT_CHAT)).toEqual([call, call]));

	it("in the main chat, with an order button behind", async () => {
		expect(await press(behind("Place your order", "Your order details"), "Your order details", "chat-main")).toEqual(["pressed Your order details", "pressed Your order details"]);
	});
});

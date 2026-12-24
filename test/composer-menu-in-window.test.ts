// @vitest-environment happy-dom
//
// Every panel of the composer's model menu is placed where it can be seen. The
// page script (public/js/chat-composer-menus.js) is evaluated verbatim and
// driven by the events the user causes. happy-dom lays nothing out, so
// `layOutPage` stands in for app.css: a panel sits where its inline styles put
// it, at a set size, and the markup says which box clips. The default sizes are
// the ones measured in the app.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/js/chat-composer-menus.js"), "utf8");

const MARGIN = 8;
const ROW = 24;
type Size = { width: number; height: number };
type Rect = { left: number; top: number; right: number; bottom: number };
let size: { root: Size; models: Size; thinking: Size };
let chip: { left: number; top: number };
/** The chat column, which hides what overflows it; null is the whole window. */
let column: Rect | null;
let switchModel: ReturnType<typeof vi.fn>;
const listeners: Array<[EventTarget, string, EventListenerOrEventListenerObject]> = [];

const byId = (id: string) => document.getElementById(id)!;
const px = (value: string, otherwise: number) => (value === "" ? otherwise : Number.parseFloat(value));
const at = (left: number, top: number, s: Size): Rect => ({ left, top, right: left + s.width, bottom: top + s.height });
const windowRect = (): Rect => ({ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight });
const wrapperRect = (): Rect => {
	const c = column ?? windowRect();
	return { left: c.left + 20, top: chip.top - 40, right: c.right - 20, bottom: chip.top + 30 };
};

function rectOf(el: HTMLElement): Rect {
	if (el.id === "chat-main") return column ?? windowRect();
	if (el.id === "input-wrapper") return wrapperRect();
	if (el.id === "model-chip") return at(chip.left, chip.top, { width: 150, height: 22 });
	const menu = byId("model-menu");
	if (el === menu || el.classList.contains("mm-col")) {
		const cap = px((menu.querySelector(".mm-col") as HTMLElement).style.maxHeight, Infinity);
		const height = Math.min(size.root.height, cap);
		const wrapper = wrapperRect();
		return at(wrapper.left + px(menu.style.left, 0), wrapper.bottom - px(menu.style.bottom, 0) - height, { width: size.root.width, height });
	}
	if (el.classList.contains("mm-fly")) {
		const s = el.classList.contains("mm-effort") ? size.thinking : size.models;
		const root = rectOf(menu);
		return at(root.left + px(el.style.left, 0), root.top + px(el.style.top, 0), { width: px(el.style.width, s.width), height: Math.min(s.height, px(el.style.maxHeight, Infinity)) });
	}
	if (el.classList.contains("mm-row")) {
		const panel = rectOf(el.parentElement!);
		const index = [...el.parentElement!.children].indexOf(el);
		return at(panel.left, panel.top + index * ROW, { width: panel.right - panel.left, height: ROW });
	}
	return windowRect();
}

function layOutPage() {
	const box = (el: HTMLElement) => rectOf(el);
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		const b = box(this as HTMLElement);
		return { ...b, x: b.left, y: b.top, width: b.right - b.left, height: b.bottom - b.top } as DOMRect;
	});
	vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) { const b = box(this); return b.right - b.left; });
	vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { const b = box(this); return b.bottom - b.top; });
}

function setWindow(width: number, height = 700) {
	Object.assign(window, { innerWidth: width, innerHeight: height });
}

beforeEach(() => {
	size = { root: { width: 172, height: 200 }, models: { width: 519, height: 260 }, thinking: { width: 120, height: 180 } };
	chip = { left: 500, top: 640 };
	column = null;
	document.body.innerHTML = `<div id="chat-main" style="overflow:hidden"><div id="input-wrapper" style="overflow:visible"><button id="model-chip"></button>
		<div id="model-menu" style="display:none"></div><div id="voice-pop" style="display:none"></div></div></div>`;
	layOutPage();
	for (const target of [document, window] as EventTarget[]) {
		const add = target.addEventListener.bind(target);
		vi.spyOn(target, "addEventListener").mockImplementation(((type: string, fn: EventListenerOrEventListenerObject) => {
			listeners.push([target, type, fn]);
			add(type, fn);
		}) as never);
	}
	const models = Array.from({ length: 12 }, (_, i) => `model-${i}`);
	const providers = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, name: `p${i}`, active: i === 0, models }));
	switchModel = vi.fn();
	new Function(
		"esc", "_providersCache", "loadProviders", "classifyModelTier", "laxSwitchModel", "LAX_EFFORT_LEVELS", "laxGetSavedEffort", "updateStatusBar",
		`${source}\nwindow.toggleModelMenu = toggleModelMenu;`,
	)(String, { providers, current: { model: "model-0" } }, vi.fn(), () => "strong", switchModel, [["low", "Low"], ["high", "High"]], () => "high", vi.fn());
});

afterEach(() => {
	for (const [target, type, fn] of listeners.splice(0)) target.removeEventListener(type, fn);
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

const panel = (name: "root" | "models" | "thinking") =>
	(name === "root" ? byId("model-menu") : document.querySelector(name === "models" ? ".mm-model-fly" : ".mm-effort")) as HTMLElement;
const hover = (selector: string) => document.querySelector(selector)!.dispatchEvent(new Event("mouseenter"));
function openAll() {
	(window as unknown as { toggleModelMenu: () => void }).toggleModelMenu();
	hover('[data-pid="p0"]');
	hover('[data-model="model-1"]');
}
function expectAllInside(within: Rect = windowRect()) {
	for (const name of ["root", "models", "thinking"] as const) {
		const r = rectOf(panel(name));
		expect.soft(r.left, `${name} left`).toBeGreaterThanOrEqual(within.left + MARGIN);
		expect.soft(r.right, `${name} right`).toBeLessThanOrEqual(within.right - MARGIN);
		expect.soft(r.top, `${name} top`).toBeGreaterThanOrEqual(within.top + MARGIN);
		expect.soft(r.bottom, `${name} bottom`).toBeLessThanOrEqual(within.bottom - MARGIN);
	}
}

/** What is drawn on top at a point: the lists lie over the menu, Thinking over both. */
function topAt(x: number, y: number): Element | undefined {
	const holds = (el: HTMLElement) => { const b = rectOf(el); return x >= b.left && x < b.right && y >= b.top && y < b.bottom; };
	const top = [panel("thinking"), panel("models"), panel("root")].find((el) => el && holds(el));
	return top && ([...top.querySelectorAll<HTMLElement>(":scope > .mm-row, :scope > .mm-col > .mm-row")].find(holds) ?? top);
}
const providerRows = () => [...document.querySelectorAll<HTMLElement>("[data-pid]")];

describe("the model menu stays where it can be seen", () => {
	it("opens every panel to the right in a wide window, where it always did", () => {
		setWindow(1920);
		openAll();
		expect(panel("root").style.left).toBe("480px");
		expect(panel("models").style.left).toBe("168px");
		expect(panel("thinking").style.left).toBe("683px");
		expectAllInside();
	});

	it("opens a list that would cross the right edge to the left of its parent", () => {
		setWindow(900);
		size.models.width = 213;
		chip.left = 560;
		openAll();
		expect(rectOf(panel("models")).right).toBe(rectOf(panel("root")).left + 4);
		expectAllInside();
	});

	it("opens Thinking to the left of a model list that ends near the right edge", () => {
		setWindow(1280);
		chip.left = 593; // the model list spans 761 to 1280 when it opens to the right
		size.models.width = 500;
		openAll();
		expect(rectOf(panel("models")).left).toBe(761);
		expect(rectOf(panel("thinking")).right).toBe(765);
		expectAllInside();
	});

	it("holds a list that fits on neither side to the room on the roomier one", () => {
		setWindow(900);
		openAll();
		expect(rectOf(panel("models"))).toMatchObject({ left: 8, right: 504 });
		expectAllInside();
	});

	it("moves the menu itself in from the right edge", () => {
		setWindow(900);
		chip.left = 800;
		openAll();
		expect(rectOf(panel("root")).right).toBe(892);
		expectAllInside();
	});

	it("keeps clear of a side panel that ends the chat column before the window", () => {
		setWindow(1600);
		column = { left: 260, top: 60, right: 1000, bottom: 700 };
		openAll();
		expectAllInside(column);
	});

	it("keeps tall panels inside a short window", () => {
		setWindow(1920, 330);
		chip.top = 290;
		size.root.height = 360;
		size.models.height = 360;
		openAll();
		expectAllInside();
	});

	it("grows a list opened near the bottom upward", () => {
		setWindow(1920);
		size.models.height = 360;
		openAll();
		expect(rectOf(panel("models")).bottom).toBe(rectOf(panel("root")).bottom);
		expectAllInside();
	});

	it("places the open panels again when the window is resized", () => {
		setWindow(1920);
		openAll();
		setWindow(900);
		window.dispatchEvent(new Event("resize"));
		expect(panel("thinking")).not.toBeNull();
		expectAllInside();
		setWindow(1920);
		window.dispatchEvent(new Event("resize"));
		expect(panel("models").style.left).toBe("168px");
		expect(panel("thinking").style.left).toBe("683px");
	});

	it("leaves a closed menu closed on resize", () => {
		setWindow(900);
		window.dispatchEvent(new Event("resize"));
		expect(byId("model-menu").style.display).toBe("none");
		expect(byId("model-menu").style.left).toBe("");
	});

	// The menu stands at 500 to 672 in a column that hides what leaves it, so
	// there is 240 px for a list on its left and 224 on its right.
	describe.each([
		["900 px wide beside the sidebar", 900, { left: 256, top: 0, right: 900, bottom: 700 }, 240],
		["1280 px wide between the sidebar and a side panel", 1280, { left: 260, top: 0, right: 900, bottom: 700 }, 236],
	])("in a window %s", (_name, width, chatColumn, roomOnLeft) => {
		beforeEach(() => {
			setWindow(width);
			column = chatColumn;
			(window as unknown as { toggleModelMenu: () => void }).toggleModelMenu();
		});

		it("leaves every provider under the pointer that hovers it", () => {
			for (const row of providerRows()) {
				row.dispatchEvent(new Event("mouseenter"));
				const list = rectOf(panel("models"));
				const menu = rectOf(panel("root"));
				expect(list.right).toBe(menu.left + 4);
				expect(list.right - list.left).toBe(roomOnLeft);
				expect(list.left).toBe(chatColumn.left + MARGIN);
				for (const other of providerRows()) {
					const r = rectOf(other);
					expect(topAt(r.left + 4, r.top + 12)).toBe(other);
					expect(topAt(r.right - 1, r.top + 12)).toBe(other);
				}
				const r = rectOf(row);
				topAt((r.left + r.right) / 2, r.top + 12)!.dispatchEvent(new Event("click", { bubbles: true }));
				expect(switchModel).not.toHaveBeenCalled();
			}
		});

		it("wraps the names of a held list and keeps its tags whole", () => {
			hover('[data-pid="p0"]');
			const row = panel("models").querySelector<HTMLElement>("[data-model]")!;
			expect(panel("models").style.minWidth).toMatch(/^0(px)?$/);
			expect(panel("models").style.overflowWrap).toBe("anywhere");
			expect(row.style.whiteSpace).toBe("normal");
			expect(row.querySelector<HTMLElement>(".mm-tag")!.style.flexShrink).toBe("0");
		});

		it("opens Thinking clear of the model rows, with each provider still showing beside it", () => {
			hover('[data-pid="p5"]');
			for (const row of document.querySelectorAll<HTMLElement>("[data-model]")) {
				row.dispatchEvent(new Event("mouseenter"));
				const thinking = rectOf(panel("thinking"));
				expect(thinking.left).toBe(rectOf(panel("models")).right - 4);
				expect(thinking.right - thinking.left).toBe(120);
				for (const provider of providerRows()) {
					const r = rectOf(provider);
					expect(topAt(r.right - 40, r.top + 12)).toBe(provider);
				}
			}
			expectAllInside(chatColumn);
		});

		it("gives the list its own width back when the window grows", () => {
			hover('[data-pid="p0"]');
			hover('[data-model="model-1"]');
			setWindow(1920);
			column = null;
			window.dispatchEvent(new Event("resize"));
			const list = panel("models");
			expect(list.style.left).toBe("168px");
			expect(panel("thinking").style.left).toBe("683px");
			for (const name of ["width", "minWidth", "overflowWrap"] as const) expect(list.style[name]).toBe("");
			expect(list.querySelector<HTMLElement>("[data-model]")!.style.whiteSpace).toBe("");
			expect(list.querySelector<HTMLElement>(".mm-tag")!.style.flexShrink).toBe("");
		});
	});

	it("opens Thinking away from the menu when the model list is on its left", () => {
		setWindow(900);
		size.models.width = 260;
		chip.left = 600;
		openAll();
		expect(rectOf(panel("models"))).toMatchObject({ left: 344, right: 604 });
		expect(rectOf(panel("thinking"))).toMatchObject({ left: 228, right: 348 });
		expectAllInside();
	});
});

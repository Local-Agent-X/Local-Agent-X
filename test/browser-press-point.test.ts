// @vitest-environment happy-dom
/**
 * What a click at a control's middle would press (src/browser/press-point.ts),
 * against a real DOM. happy-dom draws nothing, so each element is given its box
 * and the topmost one is named per case.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { OWN_SRC, PRESS_POINT_SRC, type PressPoint } from "../src/browser/press-point.js";

const pressPoint = new Function("el", `return (${PRESS_POINT_SRC})(el)`) as (el: Element) => PressPoint;
const at = (root: Document | ShadowRoot, el: Element | null) => { (root as unknown as { elementFromPoint: () => Element | null }).elementFromPoint = () => el; };
const byId = (id: string) => document.getElementById(id)!;
const boxed = (left: number, top: number, width: number, height: number) => () => ({ left, top, width, height }) as DOMRect;
/** Where the click on #it goes when #top is drawn over its middle. */
function press(html: string): PressPoint {
	document.body.innerHTML = html;
	at(document, byId("top"));
	return pressPoint(byId("it"));
}
const ITS_MIDDLE = { x: 60, y: 30 };

beforeEach(() => {
	Element.prototype.getBoundingClientRect = boxed(10, 20, 100, 20);
	Element.prototype.getClientRects = () => [{}] as unknown as DOMRectList;
	Element.prototype.scrollIntoView = () => {};
});

describe("a click at a control's middle presses it when what lies there is", () => {
	it.each([
		["something inside it", `<button id="it"><b id="top">Pay</b></button>`],
		["its own label, drawn over the real box", `<label><input type="checkbox" id="it"><span id="top"></span>I accept</label>`],
		["a label that names it", `<input type="checkbox" id="it"><label for="it"><i id="top"></i></label>`],
		["an element it lies in that holds nothing else to press", `<div id="top"><p>Agree</p><input type="checkbox" id="it"></div>`],
	])("%s", (_what, html) => expect(press(html)).toEqual(ITS_MIDDLE));

	it("something in its open shadow root", () => {
		document.body.innerHTML = `<x-button id="it"></x-button>`;
		const root = byId("it").attachShadow({ mode: "open" });
		root.innerHTML = `<span>Pay</span>`;
		at(document, byId("it"));
		at(root, root.querySelector("span"));
		expect(pressPoint(byId("it"))).toEqual(ITS_MIDDLE);
	});
});

describe("nothing is pressed, and what lies there is named, when it is", () => {
	it.each([
		["another button exactly over it", `<button id="it">Place your order</button><button class="promo" id="top">Subscribe now</button>`, "button#top"],
		["a decoration that is no part of it", `<button id="it">Pay</button><span id="top"></span>`, "span#top"],
		["another control inside its label", `<label><input type="checkbox" id="it">I accept <a href="/terms" id="top">the terms</a></label>`, "a#top"],
		["the label of another control", `<input id="it" type="checkbox"><label id="top">Newsletter <input type="checkbox"></label>`, "label#top"],
		["a card with a press handler, drawn over it", `<div onclick="open()" id="top"><button id="it">Pay</button></div>`, "div#top"],
		["a card whose framework names the handler", `<div @click="open" id="top"><button id="it">Pay</button></div>`, "div#top"],
		["a link around it, drawn over it", `<a href="/x" id="top"><button id="it">Pay</button></a>`, "a#top"],
		["a plain part of a card with a handler", `<div onclick="open()"><p id="top"><button id="it">Pay</button></p></div>`, "p#top"],
		["an element it lies in that holds another control", `<div id="top"><button id="it">Pay</button><button>Subscribe</button></div>`, "div#top"],
	])("%s", (_what, html, by) => expect(press(html)).toEqual({ by }));

	it("a control in the shadow root of what covers it", () => {
		document.body.innerHTML = `<button id="it">Pay</button><x-promo id="host"></x-promo>`;
		const root = byId("host").attachShadow({ mode: "open" });
		root.innerHTML = `<button class="sub">Subscribe</button>`;
		at(document, byId("host"));
		at(root, root.querySelector("button"));
		expect(pressPoint(byId("it"))).toEqual({ by: "button.sub" });
	});

	it("nothing: the point is off the page", () => {
		document.body.innerHTML = `<button id="it">Pay</button>`;
		at(document, null);
		expect(pressPoint(byId("it"))).toEqual({ by: "nothing" });
	});
});

describe("a control in a frame", () => {
	function framed() {
		document.body.innerHTML = `<div id="veil"></div><iframe id="f"></iframe>`;
		const frame = byId("f") as HTMLIFrameElement;
		const inner = document.implementation.createHTMLDocument("");
		inner.body.innerHTML = `<button id="it">Pay</button>`;
		const button = inner.getElementById("it")!;
		Object.defineProperty(inner, "defaultView", { value: { frameElement: frame } });
		frame.getBoundingClientRect = boxed(300, 200, 400, 300);
		at(inner, button);
		return { frame, button };
	}

	it("is pressed at its place in the main page", () => {
		const { frame, button } = framed();
		at(document, frame);
		expect(pressPoint(button)).toEqual({ x: 360, y: 230 });
	});

	it("is not pressed when the page around it lies over the frame", () => {
		const { button } = framed();
		at(document, byId("veil"));
		expect(pressPoint(button)).toEqual({ by: "div#veil" });
	});
});

describe("of several controls called the same, the click at a point goes to", () => {
	const own = new Function("els", "ref", "alone", `return (${OWN_SRC})(els, ref, alone)`) as (els: Element[], ref: { xpath: string; rect: { x: number; y: number } }, alone: boolean) => number;
	/** Three rows of a drawn checkbox called "Select row", 40 px apart; the address leads to `addressed`. */
	function rows(addressed: number[]): Element[] {
		document.body.innerHTML = `<label><input type="checkbox" aria-label="Select row"><span></span></label>`.repeat(3);
		const boxes = [...document.querySelectorAll("input")];
		boxes.forEach((box, i) => { box.getBoundingClientRect = boxed(10, 20 + i * 40, 20, 20); });
		(document as unknown as { evaluate: unknown }).evaluate = () => ({ snapshotLength: addressed.length, snapshotItem: (i: number) => boxes[addressed[i]] });
		return boxes;
	}
	const second = { xpath: "/html[1]/body[1]/label[2]/input[1]", rect: { x: 20, y: 70 } };

	it("the one at the ref's address", () => expect(own(rows([1]), { ...second, rect: { x: 0, y: 0 } }, false)).toBe(1));
	it("the one drawn where the ref's was, when the address leads nowhere or to several", () => {
		expect(own(rows([]), second, false)).toBe(1);
		expect(own(rows([0, 1, 2]), second, false)).toBe(1);
	});
	it("none, when neither says which", () => expect(own(rows([]), { ...second, rect: { x: 500, y: 500 } }, false)).toBe(-1));
	it("the only one", () => expect(own(rows([]).slice(0, 1), { ...second, rect: { x: 500, y: 500 } }, false)).toBe(0));
});

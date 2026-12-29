// @vitest-environment happy-dom
/**
 * Whether a control can be pressed at all (src/browser/usable.ts): only what is
 * certain counts against it. happy-dom draws nothing, so each element says its
 * box (`data-box="left,top,width,height"`) and how much it scrolls
 * (`data-scroll="width,height"`); the screen is 1000 by 700.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { USABLE_HELPERS } from "../src/browser/usable.js";

const whyUnusable = (el: Element) => (new Function("el", `${USABLE_HELPERS} return whyUnusable(el);`) as (el: Element) => string)(el);
const numbers = (el: Element, name: string) => (el.getAttribute(name) ?? "").split(",").map(Number);
beforeEach(() => {
	Element.prototype.getBoundingClientRect = function (this: Element) {
		const [left, top, width, height] = this.hasAttribute("data-box") ? numbers(this, "data-box") : [0, 0, 1000, 700];
		return { left, top, width, height } as DOMRect;
	};
	for (const [side, at, from] of [["Width", 0, 2], ["Height", 1, 3]] as const) {
		Object.defineProperty(Element.prototype, `client${side}`, { configurable: true, get(this: Element) { return this.hasAttribute("data-box") ? numbers(this, "data-box")[from] : [1000, 700][at]; } });
		Object.defineProperty(Element.prototype, `scroll${side}`, { configurable: true, get(this: Element) { return this.hasAttribute("data-scroll") ? numbers(this, "data-scroll")[at] : (this as Element & Record<string, number>)[`client${side}`]; } });
	}
});
const why = (html: string) => { document.body.innerHTML = html; return whyUnusable(document.getElementById("it")!); };
const AWAY = "it is shut away or off the screen";

describe("a control that surely cannot be pressed", () => {
	it.each([
		["is off", `<button id="it" disabled>Next</button>`, "it is off"],
		["is said to be off", `<a id="it" href="#" aria-disabled="true">Next</a>`, "it is off"],
		["is a pixel for screen readers", `<a id="it" href="#" style="overflow-x:hidden;overflow-y:hidden" data-box="0,0,1,1">Search</a>`, "it is only a pixel in size"],
		["is in a drawer pushed off the screen", `<div style="position:fixed;transform:translateX(-100%)" data-box="-200,0,200,700"><a id="it" href="#" data-box="-190,10,90,20">Settings</a></div>`, AWAY],
		["is in a folded panel", `<div style="overflow-x:hidden;overflow-y:hidden" data-box="0,100,300,0" data-scroll="300,200"><button id="it" data-box="0,110,90,20">Save</button></div>`, AWAY],
		["is clipped away where nothing scrolls", `<div style="overflow-x:hidden;overflow-y:hidden" data-box="0,0,300,40"><button id="it" data-box="500,0,90,20">Save</button></div>`, AWAY],
		["lies before the beginning of the page", `<button id="it" data-box="-900,50,90,20">Save</button>`, AWAY],
		["lies above the page", `<button id="it" data-box="0,-900,90,20">Save</button>`, AWAY],
	])("%s", (_what, html, reason) => expect(why(html)).toBe(reason));
});

describe("a control that may be reached is tried", () => {
	it.each([
		["below the fold", `<button id="it" data-box="0,5000,90,20">Save</button>`],
		["further along a strip that scrolls, left to right", `<div style="overflow-x:auto" data-box="0,0,220,40" data-scroll="900,40"><button id="it" data-box="700,0,90,20">4</button></div>`],
		["further along one that runs right to left", `<div dir="rtl" style="overflow-x:auto" data-box="0,0,220,40" data-scroll="900,40"><button id="it" data-box="-500,0,90,20">4</button></div>`],
		["in a menu laid out past the box that clips around it", `<div style="position:relative"><div style="overflow-x:hidden;overflow-y:hidden" data-box="0,0,120,22"><div style="position:absolute" data-box="150,60,90,20"><button id="it" data-box="150,60,90,20">Export</button></div></div></div>`],
		["far down a page whose body scrolls", `<div data-box="0,-2000,900,4000"><button id="it" data-box="0,3000,90,20">Last</button></div>`],
		["in a fixed box that a transform around it moves", `<div style="transform:translateX(0px)"><div style="position:fixed" data-box="1500,0,200,700"><button id="it" data-box="1510,0,90,20">Save</button></div></div>`],
		["in a clipping box that has no box of its own", `<div style="display:contents;overflow-x:hidden;overflow-y:hidden" data-box="0,0,0,0"><button id="it" data-box="0,0,90,20">Profile</button></div>`],
		["a thin link around something larger", `<a id="it" href="#" data-box="0,0,90,1"><b data-box="0,0,90,40">Open</b></a>`],
	])("%s", (_what, html) => expect(why(html)).toBe(""));

	it("marked aria-disabled, where the click is sent whatever the mark says", () => {
		const sent = new Function("el", `${USABLE_HELPERS} return whyUnusable(el, true);`) as (el: Element) => string;
		document.body.innerHTML = `<button aria-disabled="true">Continue</button><button disabled>Next</button>`;
		expect([...document.querySelectorAll("button")].map(sent)).toEqual(["", "it is off"]);
	});

	it("scrolled out above, in a page whose body scrolls", () => {
		document.body.scrollTop = 1500;
		expect(why(`<button id="it" data-box="0,-900,90,20">Top</button>`)).toBe("");
		document.body.scrollTop = 0;
	});
});

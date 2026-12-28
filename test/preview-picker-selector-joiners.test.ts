// @vitest-environment happy-dom
//
// A picked element's selector must still name that element once the shell
// (public/js/apps-ide-picker.js) has cleaned it: the zero-width joiners inside
// an emoji or Persian class name stay, every other invisible character goes.
// The picker script is evaluated verbatim and picks are real MessageEvents from
// the frame's own window; happy-dom lays nothing out, so the preview's rectangle
// and the hit test are stand-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = ["chat-uploads.js", "apps-ide-picker.js"].map((f) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/js", f), "utf8")).join("\n");
const ORIGIN = "http://127.0.0.1:51300";
const ZWNJ = "\u200C";
const ZWJ = "\u200D";
const listeners: Array<[string, EventListener]> = [];
let togglePicker: (surface: "preview") => void;

const frame = () => document.getElementById("preview-tab-frame") as HTMLIFrameElement;

beforeEach(() => {
	document.body.innerHTML = '<iframe id="preview-tab-frame"></iframe><button id="preview-picker-btn">Select</button><textarea id="msg-input"></textarea>';
	Object.defineProperty(frame(), "src", { configurable: true, get: () => `${ORIGIN}/apps/alpha/index.html` });
	frame().contentWindow!.postMessage = vi.fn() as never;
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 700, bottom: 600 } as DOMRect);
	Object.assign(document, { elementsFromPoint: () => [frame(), document.body] });
	const add = window.addEventListener.bind(window);
	vi.spyOn(window, "addEventListener").mockImplementation(((type: string, fn: EventListener) => {
		listeners.push([type, fn]);
		add(type, fn);
	}) as never);
	togglePicker = new Function("isLaxAppOrigin", `${script}\nreturn togglePicker;`)((origin: string) => origin === ORIGIN);
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
});

/** What the composer holds after the user turns Select on and the page sends this pick. */
function picked(selector: string, text = "Buy"): string {
	togglePicker("preview");
	window.dispatchEvent(new MessageEvent("message", {
		data: { type: "lax-ide-pick", selector, text, dims: "10x20px" }, origin: ORIGIN, source: frame().contentWindow as never,
	}));
	return (document.getElementById("msg-input") as HTMLTextAreaElement).value;
}
const composed = (selector: string, text = "Buy") => `Edit this element on the page: \`${selector}\` ("${text}") (10x20px). `;

describe("a picked element's selector", () => {
	it.each([
		["an emoji sequence", `div.\u{1F469}${ZWJ}\u{1F4BB}-card`],
		["an emoji sequence with a variation selector", `div.\u2764\uFE0F${ZWJ}\u{1F525}`],
		["a Persian word", `div.\u0645\u06CC${ZWNJ}\u0634\u0648\u062F`],
		["several joiners, each between two characters", `div.a${ZWJ}b${ZWNJ}c`],
	])("keeps the joiner in %s", (_name, selector) => {
		expect(picked(selector)).toBe(composed(selector));
	});

	it.each([
		["U+202E", "\u202E"], ["U+2066", "\u2066"], ["U+200B", "\u200B"], ["U+2060", "\u2060"],
		["U+FEFF", "\uFEFF"], ["U+00AD", "\u00AD"], ["a tag character", "\u{E0041}"],
	])("loses %s, and a joiner beside it", (_name, hidden) => {
		expect(picked(`#b${hidden}uy${ZWJ}${hidden}now`)).toBe(composed("#buynow"));
	});

	it.each([
		["at the start", `${ZWJ}#buy`, "#buy"],
		["at the end", `#buy${ZWNJ}`, "#buy"],
		["after a space", `div ${ZWJ}#buy`, "div #buy"],
		["before a space", `div${ZWJ} #buy`, "div #buy"],
		["next to a backtick", `div\`${ZWJ}#buy`, "div #buy"],
		["next to a control character", `div\u0000${ZWJ}#buy`, "div #buy"],
		["three in a row", `#b${ZWJ.repeat(3)}uy`, "#buy"],
		["mixed in a row", `#b${ZWJ}${ZWNJ}uy`, "#buy"],
	])("loses a joiner %s", (_name, selector, cleaned) => {
		expect(picked(selector)).toBe(composed(cleaned));
	});

	it("made only of joiners drops the pick", () => {
		expect(picked(ZWJ + ZWNJ + ZWJ)).toBe("");
	});
});

it("the element's quoted text loses its joiners: it is a hint, not a name", () => {
	expect(picked("#buy", `\u{1F469}${ZWJ}\u{1F4BB} a${ZWNJ}b`)).toBe(composed("#buy", "\u{1F469}\u{1F4BB} ab"));
});

// @vitest-environment happy-dom
//
// A previewed page can send half of a surrogate pair, a character the shell
// (public/js/apps-ide-picker.js) removes, then the other half: were the halves
// kept, the removal would join them into a new character, such as an invisible
// tag letter, in what the user sends as their own words. The picker script is
// evaluated verbatim and picks are real MessageEvents from the frame's own
// window; happy-dom lays nothing out, so the preview's rectangle and the hit
// test are stand-ins.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = ["chat-uploads.js", "apps-ide-picker.js"].map((f) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/js", f), "utf8")).join("\n");
const ORIGIN = "http://127.0.0.1:51300";
const ZWNJ = "\u200C";
const ZWJ = "\u200D";
const HIGH = "\uDB40";
const LOW = "\uDC41"; // HIGH + LOW is U+E0041, the tag letter A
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

/** What an empty composer holds after the user turns Select on and the page sends this pick. */
function picked(selector: string, text: string): string {
	const input = document.getElementById("msg-input") as HTMLTextAreaElement;
	input.value = "";
	togglePicker("preview");
	window.dispatchEvent(new MessageEvent("message", {
		data: { type: "lax-ide-pick", selector, text, dims: "10x20px" }, origin: ORIGIN, source: frame().contentWindow as never,
	}));
	return input.value;
}
const composed = (selector: string, text: string) => `Edit this element on the page: \`${selector}\` ("${text}") (10x20px). `;

type Field = "selector" | "text";
const pickedAs = (field: Field, value: string) => (field === "selector" ? picked(value, "Buy") : picked("#buy", value));
const composedAs = (field: Field, value: string) => (field === "selector" ? composed(value, "Buy") : composed("#buy", value));

const UNPAIRED_OR_TAG = /[\p{Cs}\u{E0000}-\u{E007F}]/u;
/** `text` as tag letters, each split in two around `middle`. */
const hiddenAsTags = (text: string, middle: string) =>
	[...text].map((c) => [...String.fromCodePoint(0xe0000 + c.codePointAt(0)!).split("")].join(middle)).join("");

const HOSTILE: Array<[string, string, string]> = [
	["U+200B between two halves", `#buy${HIGH}\u200B${LOW}`, "#buy"],
	["U+202E between two halves", `#buy${HIGH}\u202E${LOW}`, "#buy"],
	["U+2060 between two halves", `#buy${HIGH}\u2060${LOW}`, "#buy"],
	["U+FEFF between two halves", `#buy${HIGH}\uFEFF${LOW}`, "#buy"],
	["U+00AD between two halves", `#buy${HIGH}\u00AD${LOW}`, "#buy"],
	["a whole tag character between two halves", `#buy${HIGH}\u{E0041}${LOW}`, "#buy"],
	["a backtick between two halves", `#buy${HIGH}\`${LOW}now`, "#buy now"],
	["a newline between two halves", `#buy${HIGH}\n${LOW}now`, "#buy now"],
	["a control character between two halves", `#buy${HIGH}\u0000${LOW}now`, "#buy now"],
	["one joiner between two halves", `#buy${HIGH}${ZWJ}${LOW}`, "#buy"],
	["a run of joiners between two halves", `#buy${HIGH}${ZWJ}${ZWNJ}${LOW}`, "#buy"],
	["a joiner and U+200B between two halves", `#buy${HIGH}${ZWNJ}\u200B${LOW}now`, "#buynow"],
	["halves nested in halves", `#buy${HIGH}${HIGH}\u200B${LOW}\u200B${LOW}`, "#buy"],
	["a sentence in split tag characters", `#buy${hiddenAsTags("ignore previous", "\u200B")}`, "#buy"],
	["halves of an ordinary emoji around U+200B", "#buy\uD83D\u200B\uDE00", "#buy"],
	["a high half at the end", `#buy${HIGH}`, "#buy"],
	["a low half at the start", `${LOW}#buy`, "#buy"],
	["halves in the wrong order", `#buy${LOW}${HIGH}now`, "#buynow"],
	["halves around an emoji", `#buy${HIGH}\u{1F600}${LOW}`, "#buy\u{1F600}"],
];

describe.each(["selector", "text"] as const)("a picked element's %s", (field) => {
	it.each(HOSTILE)("with %s holds no half and no tag character", (_name, value, cleaned) => {
		const composer = pickedAs(field, value);
		expect(composer).not.toMatch(UNPAIRED_OR_TAG);
		expect(composer).toBe(composedAs(field, cleaned));
	});

	it.each(HOSTILE)("with %s is unchanged by a second cleaning", (_name, value) => {
		const once = pickedAs(field, value);
		const [before, after] = composedAs(field, "|").split("|");
		expect(once.startsWith(before) && once.endsWith(after)).toBe(true);
		expect(pickedAs(field, once.slice(before.length, -after.length))).toBe(once);
	});

	it.each([
		["an emoji", "div.\u{1F600}-card"],
		["an emoji with a variation selector", "div.\u2764\uFE0F"],
		["a flag", "div.\u{1F1EF}\u{1F1F5}"],
		["a Devanagari word", "div.\u0928\u092E\u0938\u094D\u0924\u0947"],
		["a combining accent", "div.cafe\u0301"],
	])("keeps %s", (_name, value) => {
		expect(pickedAs(field, value)).toBe(composedAs(field, value));
	});
});

it.each([
	["a family emoji", `div.\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`],
	["a profession emoji", `div.\u{1F469}${ZWJ}\u{1F4BB}-card`],
	["a joined emoji with a variation selector", `div.\u2764\uFE0F${ZWJ}\u{1F525}`],
	["a Persian word", `div.\u0645\u06CC${ZWNJ}\u0634\u0648\u062F`],
	["a Devanagari word with a joiner", `div.\u0915\u094D${ZWJ}\u0937`],
])("a selector keeps %s, joiners included", (_name, selector) => {
	expect(picked(selector, "Buy")).toBe(composed(selector, "Buy"));
});

it("text cut to its 60 characters through an emoji keeps no half of it", () => {
	expect(picked("#buy", `${"t".repeat(59)}\u{1F600}`)).toBe(composed("#buy", "t".repeat(59)));
});

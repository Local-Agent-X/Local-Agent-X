// @vitest-environment happy-dom
/**
 * Selector-addressed actions reach what the snapshot can see
 * (src/browser/selector-compat.ts, src/browser/in-app-scripts.ts), against a
 * real DOM: an element in an open shadow root is found (it used to be "not
 * found" every time), a match in the page itself always wins, and a selector
 * click is pressed at a point that is the element's own.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { selectorQuery } from "../src/browser/selector-compat.js";
import { selectorPointScript } from "../src/browser/in-app-scripts.js";

const BOX = { x: 100, y: 200, width: 20, height: 20, top: 200, left: 100, right: 120, bottom: 220 };

beforeEach(() => {
	document.body.innerHTML = "";
	Element.prototype.getBoundingClientRect = () => ({ ...BOX }) as DOMRect;
	Element.prototype.scrollIntoView = () => {};
});

const query = (selector: string) => new Function(`return ${selectorQuery(selector)}`)() as Element | null;
const point = (selector: string) => new Function(`return ${selectorPointScript(selector)}`)() as { ok: boolean; clear?: boolean; x?: number; y?: number; error?: string };

describe("a selector reaches an open shadow root", () => {
	it("finds the control inside it when the page itself has none", () => {
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = host.attachShadow({ mode: "open" });
		root.innerHTML = `<i data-cy="add_variant" class="fa fa-plus-circle"></i>`;
		expect(query(`i[data-cy="add_variant"]`)).toBe(root.querySelector("i"));
	});

	it("a match in the page itself wins over one in a shadow root", () => {
		document.body.innerHTML = `<button id="save">Save</button>`;
		const host = document.createElement("div");
		document.body.appendChild(host);
		host.attachShadow({ mode: "open" }).innerHTML = `<button id="save">Save</button>`;
		expect(query("#save")).toBe(document.getElementById("save"));
	});

	it("still answers null when nothing anywhere matches, and {bad} for css the browser rejects", () => {
		expect(query(`[data-cy="nothing"]`)).toBeNull();
		expect(query("[")).toHaveProperty("bad");
	});
});

describe("where a selector click presses", () => {
	it("at the element's centre, when that point is its own", () => {
		document.body.innerHTML = `<span id="plus" class="icon-plus"></span>`;
		const target = document.getElementById("plus")!;
		(document as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => target;
		expect(point("#plus")).toMatchObject({ ok: true, clear: true, x: 110, y: 210 });
	});

	it("flags a point something else covers, so the page's own click is used instead", () => {
		document.body.innerHTML = `<span id="plus"></span><div id="toast"></div>`;
		const toast = document.getElementById("toast")!;
		(document as unknown as { elementFromPoint: () => Element }).elementFromPoint = () => toast;
		expect(point("#plus")).toMatchObject({ ok: true, clear: false });
	});

	it("says not found for a selector that matches nothing", () => {
		expect(point("#missing")).toEqual({ ok: false, error: "not-found" });
	});
});

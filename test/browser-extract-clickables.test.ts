// @vitest-environment happy-dom
/**
 * Controls a page did not mark up as controls (src/browser/extract-clickables.ts),
 * against a real DOM: the tricky patterns that left the agent nothing to click.
 *
 * The case that found it (2026-11-29): Thrive's "Add loaded variants to
 * purchase order" list, a blue + per row, each `<i class="fa fa-plus-circle"
 * data-cy="add_variant">` with a click handler attached in code. The snapshot
 * listed none of them, and the agent told the owner it was "the way the
 * browser tool works".
 *
 * happy-dom does no layout: each element's box comes from its data-box
 * attribute ("WxH"), else a default 120x24 box.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { EXTRACTOR_SCRIPT, type RawElement } from "../src/browser/extract.js";
import { commitControlOf } from "../src/tools/browser-tools/agent-gates.js";

beforeEach(() => {
	document.body.innerHTML = "";
	const box = (el: Element) => {
		const [w, h] = (el.getAttribute("data-box") || "120x24").split("x").map(Number);
		return { x: 10, y: 20, width: w, height: h, top: 20, left: 10, right: 10 + w, bottom: 20 + h } as DOMRect;
	};
	Element.prototype.getBoundingClientRect = function (this: Element) { return box(this); };
	Element.prototype.getClientRects = function (this: Element) { return [box(this)] as unknown as DOMRectList; };
	if (typeof (globalThis as { CSS?: unknown }).CSS === "undefined") {
		(globalThis as { CSS?: unknown }).CSS = { escape: (s: string) => s.replace(/([^\w-])/g, "\\$1") };
	}
});

const extract = (): RawElement[] => new Function(`return ${EXTRACTOR_SCRIPT}`)()({ vpWidth: 1280, vpHeight: 800 }) as RawElement[];
const PTR = `style="cursor:pointer"`;

const row = (product: string, extra = "") =>
	`<div class="row" data-box="400x48"><span>${product}</span><span>Protein</span><span>Qty in stock: 0</span>` +
	`<i class="fa fa-plus-circle${extra}" data-cy="add_variant" ${PTR} data-box="16x16"></i></div>`;

describe("a list of icon-only buttons, one per row (Thrive's +)", () => {
	it("gives each its own ref, named from its test hook and icon, saying which row it is in", () => {
		document.body.innerHTML = row("PROTEIN SYNTHESIS 5lb CREAMY CHOCOLATE") + row("PROTEIN SYNTHESIS 5lb STRAWBERRY") + row("PROTEIN SYNTHESIS COOKIES 5LB");
		const icons = extract().filter((e) => e.tag === "I");
		expect(icons.map((e) => e.name)).toEqual([
			"add variant (plus circle) · PROTEIN SYNTHESIS 5lb CREAMY CHOCOLATE Protein Qty in stock:",
			"add variant (plus circle) · PROTEIN SYNTHESIS 5lb STRAWBERRY Protein Qty in stock: 0",
			"add variant (plus circle) · PROTEIN SYNTHESIS COOKIES 5LB Protein Qty in stock: 0",
		]);
		expect(icons.every((e) => e.role === "button")).toBe(true);
	});

	it("marks the greyed-out ones disabled, so the agent leaves them alone", () => {
		document.body.innerHTML = row("CHOCOLATE 5LB", " disabled") + row("STRAWBERRY 5LB");
		const [done, open] = extract().filter((e) => e.tag === "I");
		expect(done.state).toEqual({ disabled: true });
		expect(open.state).toBeUndefined();
	});
});

describe("other controls the page did not mark up", () => {
	it("an icon inside a clickable row is a ref of its own, beside the row", () => {
		document.body.innerHTML = `<div class="card" ${PTR} data-box="400x60">Order #4471 <i class="mdi mdi-pencil" ${PTR} data-box="18x18"></i></div>`;
		const els = extract();
		expect(els.find((e) => e.tag === "DIV")?.name).toBe("Order #4471");
		expect(els.find((e) => e.tag === "I")?.name).toBe("pencil · Order #4471");
	});

	it("a span made into a link is a button named by its text", () => {
		document.body.innerHTML = `<span class="action" ${PTR}>View details</span>`;
		expect(extract()).toMatchObject([{ role: "button", name: "View details", tag: "SPAN" }]);
	});

	it("an unlabelled trash icon is named so the delete rule still catches it", async () => {
		document.body.innerHTML = `<li data-box="300x30">Old invoice <span class="icon-trash" ${PTR} data-box="16x16"></span></li>`;
		const trash = extract().find((e) => e.tag === "SPAN")!;
		expect(trash.name).toBe("trash · Old invoice");
		const look = async () => ({ currentRefs: [{ id: 1, name: trash.name }] as never });
		expect((await commitControlOf("click", { ref: 1 }, look))?.kind.risk).toBe("destructive");
	});

	it("unlabelled buttons in rows are told apart by their row, and aria-disabled reads as disabled", () => {
		document.body.innerHTML =
			`<table><tbody><tr data-box="400x30"><td>Strawberry</td><td><button aria-label="Add" data-box="20x20"></button></td></tr>` +
			`<tr data-box="400x30"><td>Chocolate</td><td><button aria-label="Add" aria-disabled="true" data-box="20x20"></button></td></tr></tbody></table>`;
		const buttons = extract().filter((e) => e.tag === "BUTTON");
		expect(buttons.map((e) => e.name)).toEqual(["Add · Strawberry", "Add · Chocolate"]);
		expect(buttons[1].state).toEqual({ disabled: true });
	});
});

describe("a link that only goes to another page", () => {
	const A = `href="https://news.example/a"`;
	const leaves = (html: string) => { document.body.innerHTML = html; return extract().filter((e) => e.tag === "A").map((e) => e.leaves === true); };

	it.each([A, `${A} target="_blank" class="x" rel="next" title="n" style="color:red" role="link" tabindex="0" aria-label="n" itemprop="url" accesskey="n"`,
		...["data-v-7ba5bd90", "data-ved", "data-testid", "data-turbo", "data-anything", "download", "type", "ng-class", "hx-boost", "hx-target", "wire:navigate"].map((name) => `${A} ${name}="1"`)])("is marked: %s", (attrs) => {
		expect(leaves(`<a ${attrs}>n <b class="c" data-x="1">x</b></a>`)).toEqual([true]);
	});

	it.each(["ping", "onfocus", "onmouseover", "onclick", "onmousedown", "onpointerup", "onkeydown", "onsubmit", "@click", "@click.prevent", "v-on:click", "ng-click", "data-ng-click", "wire:click", "wire:click.prevent", "x-on:click", "jsaction", "hx-get", "hx-delete", "data-hx-post",
		"data-method", "data-turbo-method", "data-remote", "up-method", "data-confirm", "data-turbo-confirm", "formaction"])(
		"is not marked with an attribute that names an action: %s", (name) => { expect(leaves(`<a ${A} ${name}="1">n</a>`)).toEqual([false]); });

	it.each([`href="#"`, `href="#!"`, `href="#del"`, `href=""`, `href="javascript:void(0)"`, `href="mailto:a@b.example"`, `href="tel:1"`, `tabindex="0"`])("is not marked when it goes to no other page: %s", (attrs) => {
		expect(leaves(`<a ${attrs}>n</a>`)).toEqual([false]);
		expect(leaves(`<base href="https://news.example/"><a ${attrs}>n</a>`)).toEqual([false]);
	});

	it("goes by what is in it and by press handlers around it, not by what the page as a whole carries", () => {
		expect(leaves(`<a ${A}>n<button>x</button></a>`)).toEqual([false]);
		expect(leaves(`<a ${A}>n<span onclick="1">x</span></a>`)).toEqual([false]);
		for (const name of ["onclick", "@click", "v-on:click.stop", "hx-get", "data-hx-post", "wire:click", "ng-click"]) {
			expect(leaves(`<div ${name}="1"><p><a ${A}>n</a></p></div>`), name).toEqual([false]);
			expect(leaves(`<a ${A}>n<b><i ${name}="1">x</i></b></a>`), name).toEqual([false]);
		}
		for (const attr of ["data-bs-theme", "ng-version", "data-turbo", "hx-boost", "hx-target", "jsaction", "onload", "onscroll", "onfocus"]) expect(leaves(`<main ${attr}="1"><a ${A}>n</a></main>`), attr).toEqual([true]);
	});
});

describe("what stays out", () => {
	it("a decorative icon nobody can click", () => {
		document.body.innerHTML = `<p>Rated <i class="fa fa-star" data-box="12x12"></i></p>`;
		expect(extract()).toEqual([]);
	});

	it("an icon inside a real link or button is not listed twice: the link is the control", () => {
		document.body.innerHTML = `<a href="/cart" ${PTR}>Cart <i class="fa fa-shopping-cart" ${PTR} data-box="14x14"></i></a>`;
		expect(extract().map((e) => e.tag)).toEqual(["A"]);
	});
});

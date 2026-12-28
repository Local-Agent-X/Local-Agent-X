// @vitest-environment happy-dom
//
// What a click by selector lands on, read by the page script against a real
// DOM. happy-dom lays nothing out, so each element gets the box its data-box
// names ("left top width height"), or one that covers the whole page.
import { build } from "esbuild";
import type { Page } from "playwright";
import { beforeAll, describe, expect, it } from "vitest";
import * as source from "./selector-control.js";

// This project compiles without the DOM lib.
interface El { getAttribute(n: string): string | null; attachShadow(o: { mode: string }): { innerHTML: string } }
const dom = globalThis as unknown as {
  document: { body: { innerHTML: string }; documentElement: { setAttribute(n: string, v: string): void }; querySelector(s: string): El | null; querySelectorAll(s: string): ArrayLike<El> };
  HTMLElement: { prototype: { getBoundingClientRect: (this: El) => unknown } };
};
const inPage = async (script: string): Promise<unknown> => (0, eval)(script) as unknown;
/** Playwright's side: it hands the element it found to the function it is given. */
const driver = {
  locator: (selector: string) => ({
    count: async () => dom.document.querySelectorAll(selector).length,
    first: () => ({ evaluate: async (read: (el: unknown) => unknown) => read(dom.document.querySelector(selector)) }),
  }),
} as unknown as Page;

beforeAll(() => {
  dom.document.documentElement.setAttribute("lang", "en");
  dom.HTMLElement.prototype.getBoundingClientRect = function () {
    const [left, top, width, height] = (this.getAttribute("data-box") ?? "0 0 300 80").split(" ").map(Number);
    return { left, top, width, height, x: left, y: top };
  };
});

const ROUTES: Array<[string, (module: typeof source, selector: string) => Promise<source.SelectorAnswer>]> = [
  ["in-app", (module, selector) => module.controlAtSelector(inPage, selector)],
  ["driver", (module, selector) => module.controlAtLocator(driver, selector)],
];

describe.each(ROUTES)("the control a click by selector lands on (%s)", (_route, read) => {
  const at = (html: string, selector = ".pay") => { dom.document.body.innerHTML = html; return read(source, selector); };

  it("reads the same when the module was compiled with keepNames, as tsx compiles it", async () => {
    const { outputFiles } = await build({ entryPoints: ["src/browser/selector-control.ts"], bundle: true, write: false, format: "esm", platform: "node", packages: "external", keepNames: true });
    expect(outputFiles[0].text).toContain("__name(");
    const compiled = await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`) as typeof source;
    dom.document.body.innerHTML = `<div class=pay><input type=submit value="Оплатить"></div>`;
    expect(await read(compiled, ".pay")).toMatchObject({ tag: "INPUT", type: "submit", name: "Оплатить", lang: "en" });
  });

  it.each(["submit", "Button", "menuitem", "tab", "none"])("a real button, whatever role the page wrote: %s", async (role) => {
    expect(await at(`<button role="${role}"><span class=pay>Оформить заказ</span></button>`)).toMatchObject({ tag: "BUTTON", role, name: "Оформить заказ" });
  });

  it("the element an id names, not another of that name", async () => {
    expect(await at(`<input type=radio name=payment aria-label="Карта"><button id=payment>Оплатить</button>`, "#payment")).toMatchObject({ tag: "BUTTON", name: "Оплатить" });
  });

  it("the control inside a wrapper, at the point the click takes", async () => {
    expect(await at(`<div class=pay><input type=submit value="Оплатить"></div>`)).toMatchObject({ tag: "INPUT", name: "Оплатить" });
    expect(await at(`<div class=pay><button data-box="0 0 100 80">Назад</button><button data-box="100 0 200 80">Оплатить</button></div>`)).toMatchObject({ name: "Оплатить" });
    expect(await at(`<div class=pay>Apply coupon <button data-box="0 0 20 20">日本語</button></div>`)).toMatchObject({ tag: "DIV" });
  });

  it("a link, saying whether it only goes to another page", async () => {
    expect(await at(`<a class=pay href="https://news.example/a">Новости</a>`)).toMatchObject({ tag: "A", leaves: true });
    expect(await at(`<a class=pay href="#">Удалить</a>`)).toMatchObject({ tag: "A", leaves: false });
  });

  it("the field of a label", async () => {
    expect(await at(`<label class=pay><input type=checkbox data-box="0 0 0 0"> Согласен</label>`)).toMatchObject({ tag: "INPUT", type: "checkbox" });
  });

  it("a button in the open shadow root of the element", async () => {
    dom.document.body.innerHTML = `<div class=pay></div>`;
    dom.document.querySelector(".pay")!.attachShadow({ mode: "open" }).innerHTML = `<button>Оплатить</button>`;
    expect(await read(source, ".pay")).toMatchObject({ tag: "BUTTON", name: "Оплатить" });
  });

  it("a block by its own text, not the clickable region around it", async () => {
    const terms = `<p>${"Delivery details and terms. ".repeat(30)}</p>`;
    expect(await at(`<div onclick="0">${terms}<div class=pay>Оплатить</div></div>`)).toMatchObject({ tag: "DIV", name: "Оплатить" });
    expect(await at(`<div onclick="0"><nav><a href="#">日本語</a></nav><div class=pay>Apply coupon</div></div>`)).toMatchObject({ name: "Apply coupon" });
    expect(await at(`<div class=pay>${terms}</div>`)).toBeNull();
  });

  it("one with no letters by the clickable region it is part of, else as nameless", async () => {
    expect(await at(`<div onclick="0">Оплатить <b class=pay>100</b></div>`)).toMatchObject({ name: "Оплатить 100" });
    for (const [html, name] of [
      [`<span class=pay onclick="0">+</span>`, "+"], [`<div class=pay>×</div>`, "×"], [`<button class=pay><svg></svg></button>`, ""], [`<i class=pay></i>`, ""],
    ]) expect(await at(`${html}<a href="#">日本語</a>`), html).toMatchObject({ name });
  });
});

describe("when the page cannot say", () => {
  it("answers with the selector's own words when the in-app view finds nothing, else null", async () => {
    dom.document.body.innerHTML = `<button>Pay</button>`;
    expect(await source.controlAtSelector(inPage, "text=Commander")).toEqual({ text: "Commander" });
    expect(await source.controlAtSelector(inPage, "#pay")).toBeNull();
    expect(await source.controlAtSelector(async () => { throw new Error("navigated"); }, "#pay")).toBeNull();
    expect(await source.controlAtLocator(driver, "#pay")).toBeNull();
    expect(await source.controlAtLocator({ locator: () => { throw new Error("bad selector"); } } as unknown as Page, "??")).toBeNull();
  });
});

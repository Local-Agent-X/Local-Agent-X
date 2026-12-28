// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true}}
//
// The page's own facts, read by the frame scan's script against a real DOM.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { scanFrames } from "./iframe-detector.js";

// This project compiles without the DOM lib.
const dom = globalThis as unknown as {
  document: { body: { innerHTML: string }; documentElement: { setAttribute(n: string, v: string): void; removeAttribute(n: string): void } };
  HTMLElement: { prototype: { getBoundingClientRect: () => unknown } };
};
const evaluate = vi.fn(async (script: string) => (0, eval)(script) as unknown);
const page = { url: () => "https://shop.example/checkout", evaluate } as unknown as Page;
// happy-dom reports no default visibility, so the page says it.
const factsOf = async (html: string) => { dom.document.body.innerHTML = `<div style="visibility: visible">${html}</div>`; return (await scanFrames(page)).page; };

beforeAll(() => { dom.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 10, y: 10, width: 304, height: 78 }); });

describe("whether a page takes card payment", () => {
  it.each([
    `<input autocomplete="cc-number">`, `<input autocomplete="section-a billing CC-CSC">`, `<select autocomplete="cc-exp-month"></select>`,
    `<iframe src="https://pay.example/card" allow="payment *"></iframe>`, `<iframe src="https://pay.example/card" allow="fullscreen; payment 'src'"></iframe>`,
  ])("yes: %s", async (html) => { expect((await factsOf(html)).takesCard).toBe(true); });

  it.each([
    `<input name="cardnumber" autocomplete="off">`, `<input autocomplete="email">`, `<button>Оформить заказ</button>`,
    `<div style="visibility: hidden"><input autocomplete="cc-number"></div>`, `<div style="opacity: 0"><iframe src="https://pay.example/c" allow="payment"></iframe></div>`,
    `<iframe src="https://video.example/" allow="fullscreen; autoplay"></iframe>`, `<iframe src="https://ads.example/" allow="payment 'none'"></iframe>`,
  ])("no: %s", async (html) => { expect((await factsOf(html)).takesCard).toBe(false); });
});

describe("below the page itself", () => {
  type Node_ = { attachShadow(o: { mode: string }): { innerHTML: string } };
  const doc = dom.document as unknown as { querySelector(s: string): Node_; querySelectorAll(s: string): ArrayLike<object>; implementation: { createHTMLDocument(): { body: { innerHTML: string }; documentElement: { setAttribute(n: string, v: string): void }; querySelector(s: string): object } } };
  /** A same-origin frame's document: happy-dom loads none, so the frame is handed it. */
  const inside = (frame: object, html: string, lang = "") => {
    const inner = doc.implementation.createHTMLDocument();
    inner.body.innerHTML = `<div style="visibility: visible">${html}</div>`;
    if (lang) inner.documentElement.setAttribute("lang", lang);
    Object.defineProperty(frame, "contentDocument", { value: inner });
    return inner;
  };

  it("finds a card field in an open shadow root", async () => {
    dom.document.body.innerHTML = `<div id=h style="visibility: visible"></div>`;
    doc.querySelector("#h").attachShadow({ mode: "open" }).innerHTML = `<input style="visibility: visible" autocomplete="cc-number">`;
    expect((await scanFrames(page)).page.takesCard).toBe(true);
  });

  it("lists each frame's language on a page that takes no card too", async () => {
    dom.document.body.innerHTML = `<div style="visibility: visible"><iframe src="about:blank"></iframe></div>`;
    inside(doc.querySelectorAll("iframe")[0], "", "fr");
    expect((await scanFrames(page)).page).toMatchObject({ takesCard: false, frames: [{ url: "about:blank", lang: "fr" }] });
  });

  it("finds one two frames down, and lists each frame's own language", async () => {
    dom.document.body.innerHTML = `<div style="visibility: visible"><iframe name=pay></iframe><iframe name=ad></iframe></div>`;
    const [pay, ad] = Array.from(doc.querySelectorAll("iframe"));
    const outer = inside(pay, `<iframe></iframe>`, "fr");
    inside(outer.querySelector("iframe"), `<input autocomplete="cc-number">`);
    inside(ad, "", "en");
    expect((await scanFrames(page)).page).toEqual({ lang: "", takesCard: true, frames: [{ url: "", lang: "fr" }, { url: "", lang: "en" }] });
  });
});

it("reads the declared language, bounded, in the frame scan's one trip", async () => {
  dom.document.documentElement.setAttribute("lang", " fr-CA ");
  evaluate.mockClear();
  expect((await factsOf("")).lang).toBe("fr-CA");
  expect(evaluate).toHaveBeenCalledTimes(1);
  dom.document.documentElement.setAttribute("lang", "x".repeat(500));
  expect((await factsOf("")).lang).toHaveLength(35);
  dom.document.documentElement.removeAttribute("lang");
  expect((await factsOf("")).lang).toBe("");
});

it("throws when the scan fails or answers something else", async () => {
  evaluate.mockRejectedValueOnce(new Error("Execution context was destroyed"));
  await expect(scanFrames(page)).rejects.toThrow("Execution context was destroyed");
  evaluate.mockResolvedValueOnce([]);
  await expect(scanFrames(page)).rejects.toThrow("nothing readable");
});

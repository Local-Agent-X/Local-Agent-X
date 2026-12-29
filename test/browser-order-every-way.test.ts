// @vitest-environment happy-dom
/**
 * One control, one question: however the agent names an order button, the main
 * chat is asked the same, and however it names any other control, it is not. No
 * page here takes a card, so nothing but the control itself says that it orders.
 * The browser tool, its gates and both backends are real (helpers/fake-press-page.ts);
 * what needs a real browser is in browser-order-every-way-real.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/browser/stability.js", async () => (await import("./helpers/fake-press-page.js")).stability());
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/fake-press-page.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/fake-press-page.js")).isolatedRead(original));
vi.mock("../src/browser/index.js", async () => (await import("./helpers/fake-press-page.js")).backends());
vi.mock("../src/approval-manager.js", async () => (await import("./helpers/fake-press-page.js")).approvals());

import { createBrowserTools } from "../src/tools/browser-tools/index.js";
import { _resetPressGuardForTest } from "../src/browser/press-guard.js";
import { _resetPurchaseGuardForTest } from "../src/tools/browser-tools/purchase-guard.js";
import type { BrowserBackend } from "../src/browser/backend.js";
import { fake, FAKE_BROWSERS, layOut } from "./helpers/fake-press-page.js";

type Args = Record<string, unknown>;
/** Every way to name the one button on the page, `name` being what it is called. */
const WAYS: Array<[string, (name: string) => Args | Promise<Args>]> = [
  ["its number", async (name) => ({ action: "click", ref: (await (fake.manager as BrowserBackend).observe()).currentRefs.find((r) => r.name === name)!.id })],
  ["its words", (name) => ({ action: "click_text", text: name })],
  ["a part of its words", (name) => ({ action: "click_text", text: name.split(" ").slice(1).join(" ") })],
  ["an instruction", (name) => ({ action: "act", text: `click ${name}` })],
  ["a class", () => ({ action: "click", selector: ".k" })],
  ["an id", () => ({ action: "click", selector: "#x1" })],
  ["its place", () => ({ action: "click", selector: "main > button" })],
  ["text=", (name) => ({ action: "click", selector: `text=${name}` })],
  ["role=", (name) => ({ action: "click", selector: `role=button[name="${name}"]` })],
  ["an XPath", () => ({ action: "click", selector: "xpath=//button" })],
  ["Enter", () => { document.querySelector<HTMLElement>("#x1")!.focus(); return { action: "press", key: "Enter" }; }],
  ["Space", () => { document.querySelector<HTMLElement>("#x1")!.focus(); return { action: "press", key: "Space" }; }],
];
/** The in-app browser has no such engines: it finds nothing and presses nothing,
 *  though a selector that spells an order out is asked about first. */
const UNREAD_IN_APP = ["role=", "an XPath"];

const run = (args: Args) => createBrowserTools(() => "chat-main")[0].execute({ ...args, _sessionId: "chat-main", _onEvent: () => {} });
const page = (name: string) => { document.body.innerHTML = `<main><p>One lamp</p><button class="k" id="x1">${name}</button></main>`; };

beforeEach(() => { layOut(); _resetPressGuardForTest(); _resetPurchaseGuardForTest(); });

describe.each(Object.keys(FAKE_BROWSERS))("in %s", (browser) => {
  const cards = () => fake.cards.map((card) => card.toolName);
  describe.each(WAYS)("by %s", (way, naming) => {
    const nothing = browser === "the in-app browser" && UNREAD_IN_APP.includes(way);
    beforeEach(async () => { fake.manager = await FAKE_BROWSERS[browser](); });

    it.each(["Place your order", "Buy now", "Pay $12.00", "Buy now: 12 months"])("%s is asked about, and a no presses nothing", async (name) => {
      page(name);
      fake.answer = async () => false;
      await run(await naming(name));
      if (!nothing) expect(cards()).toEqual(["browser.place_order"]);
      if (!nothing && way !== "an instruction" && way !== "a part of its words") expect(fake.cards[0].context).toContain(`"${name}"`);
      expect(fake.pressed).toEqual([]);
    });

    it("the yes presses it, on that one card", async () => {
      page("Place your order");
      const result = await run(await naming("Place your order"));
      if (!nothing) expect(cards()).toEqual(["browser.place_order"]);
      expect(fake.pressed).toEqual(nothing ? [] : ["x1"]);
      if (!nothing) expect(result.content).toContain("ORDER BUTTON PRESSED");
    });

    it.each(["Add to cart", "Your order history", "Delete everything"])("%s is not", async (name) => {
      page(name);
      await run(await naming(name));
      expect(cards()).toEqual([]);
      expect(fake.pressed).toEqual(nothing ? [] : ["x1"]);
    });
  });

  describe("a button that is an order button only", () => {
    beforeEach(async () => { fake.manager = await FAKE_BROWSERS[browser](); fake.answer = async () => false; });
    it.each([["a class", ".k"], ["its place", "main > button"]])("by its id, found by %s", async (_way, selector) => {
      document.body.innerHTML = `<main><button class="k" id="placeYourOrder1">Continue</button></main>`;
      await run({ action: "click", selector });
      expect(cards()).toEqual(["browser.place_order"]);
      expect(fake.pressed).toEqual([]);
    });
    it("by the selector's wording is asked about as before, under its own name", async () => {
      document.body.innerHTML = `<main><button class="buy-now">Weiter</button></main>`;
      await run({ action: "click", selector: ".buy-now" });
      expect(fake.cards[0].context).toContain('"Weiter"');
      expect(fake.pressed).toEqual([]);
    });
  });

  it.each([["a class", { action: "click", selector: ".k" }], ["its words", { action: "click_text", text: "Buy now" }], ["part of its words", { action: "click_text", text: "now" }]])("one that appears after the gates looked is asked about too, by %s", async (_way, args) => {
    fake.manager = await FAKE_BROWSERS[browser]();
    document.body.innerHTML = "<main><p>Loading</p></main>";
    fake.answer = async () => false;
    // In the page once the gates have looked for the last time.
    const controlAt = (fake.manager as BrowserBackend).controlAt.bind(fake.manager) as (target: never) => Promise<unknown>;
    let looks = 0;
    const last = "selector" in args ? 2 : 1;
    Object.defineProperty(fake.manager, "controlAt", { value: async (target: never) => { const seen = await controlAt(target); if (++looks === last) page("Buy now"); return seen; } });
    await run(args);
    expect(cards().every((card) => card === "browser.place_order")).toBe(true);
    expect(fake.cards.length).toBeGreaterThan(0);
    expect(fake.pressed).toEqual([]);
  });

  it("an order button with the focus that the list does not have is asked about by a key", async () => {
    fake.manager = await FAKE_BROWSERS[browser]();
    page("Buy now");
    const whole = fake.manager as BrowserBackend;
    fake.manager = Object.create(whole, { observe: { value: async () => ({ ...(await whole.observe()), currentRefs: [] }) } });
    document.querySelector<HTMLElement>("#x1")!.focus();
    fake.answer = async () => false;
    await run({ action: "press", key: "Enter" });
    expect(cards()).toEqual(["browser.place_order"]);
    expect(fake.pressed).toEqual([]);
  });
});

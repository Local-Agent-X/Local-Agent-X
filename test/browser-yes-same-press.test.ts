// @vitest-environment happy-dom
/**
 * A yes is to the press its card named: another button, item or payment is asked
 * about anew, and one where nothing of that changed is not. Through the browser
 * tool, on both backends, with no browser needed (helpers/fake-press-page.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/browser/stability.js", async () => (await import("./helpers/fake-press-page.js")).stability());
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/fake-press-page.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/fake-press-page.js")).isolatedRead(original));
vi.mock("../src/browser/index.js", async () => (await import("./helpers/fake-press-page.js")).backends());
vi.mock("../src/approval-manager.js", async () => (await import("./helpers/fake-press-page.js")).approvals());

import type { BrowserBackend } from "../src/browser/backend.js";
import { _resetPressGuardForTest } from "../src/browser/press-guard.js";
import { pageOf } from "../src/browser/single-press.js";
import { AGENT_CHAT, bindTestAgent } from "../src/tools/browser-tools/agent-binding.test-helper.js";
import { createBrowserTools } from "../src/tools/browser-tools/index.js";
import { _resetMoneyPressGateForTest } from "../src/tools/browser-tools/money-press-gate.js";
import { _resetPurchaseGuardForTest } from "../src/tools/browser-tools/purchase-guard.js";
import { fake, FAKE_BROWSERS, layOut, URL_NOW } from "./helpers/fake-press-page.js";

type Args = Record<string, unknown>;
const run = (args: Args, sessionId: string) => createBrowserTools(() => sessionId)[0].execute({ ...args, _sessionId: sessionId, _onEvent: () => {} });
const click = (selector: string): Args => ({ action: "click", selector });
const ENTER: Args = { action: "press", key: "Enter" };
const set = (html: string) => { document.body.innerHTML = html; };
const focus = (selector: string) => document.querySelector<HTMLElement>(selector)!.focus();
const cards = () => fake.cards.map((card) => card.toolName.replace("browser.", ""));
/** Yes to the first card, after `meanwhile`; no to any other. */
const yesOnce = (meanwhile: () => void = () => {}) => { fake.answer = async (nth) => { if (nth === 1) meanwhile(); return nth === 1; }; };
const BANK = "https://www.chase.com/transfer";

let release: () => void;
beforeEach(() => { layOut(); _resetPressGuardForTest(); _resetPurchaseGuardForTest(); _resetMoneyPressGateForTest(); release = bindTestAgent({ freed: [], trusted: false }); });
afterEach(() => release());

describe.each(Object.keys(FAKE_BROWSERS))("in %s", (browser) => {
  beforeEach(async () => { fake.manager = await FAKE_BROWSERS[browser](); });
  const refOf = async (nth: number) => (await (fake.manager as BrowserBackend).observe()).currentRefs.filter((r) => r.name === "Buy now")[nth].id;

  describe("a personal agent's Enter", () => {
    it("asks about the button that has the focus, once, and presses it", async () => {
      set(`<button>Reply</button><button id="go">Send</button>`);
      focus("#go");
      yesOnce();
      await run(ENTER, AGENT_CHAT);
      expect(cards()).toEqual(["agent_commit"]);
      expect(fake.cards[0].context).toContain('"Send"');
      expect(fake.cards[0].context).not.toContain("Reply");
      expect(fake.pressed).toEqual(["go"]);
    });
    it("asks about the button of the form its field is in", async () => {
      set(`<button>Reply</button><form><input id="f"><button id="go">Send</button></form>`);
      focus("#f");
      yesOnce();
      await run(ENTER, AGENT_CHAT);
      expect(fake.cards[0].context).toContain('"Send"');
      expect(fake.pressed).toEqual(["go"]);
    });
    it("does not ask for a button that sends nothing", async () => {
      set(`<button>Reply</button><button id="go">Next</button>`);
      focus("#go");
      await run(ENTER, AGENT_CHAT);
      expect(cards()).toEqual([]);
      expect(fake.pressed).toEqual(["go"]);
    });
    it("in a message names every button that may send it, and goes through on one yes", async () => {
      set(`<button>Reply</button><button>Send</button><textarea id="t"></textarea>`);
      focus("#t");
      yesOnce();
      expect((await run(ENTER, AGENT_CHAT)).isError).toBeFalsy();
      expect(cards()).toEqual(["agent_commit"]);
      expect(fake.cards[0].context).toContain('"Reply or Send"');
    });
  });

  describe("an ordinary chat's yes on a bank's page", () => {
    const PAY = (sum: string, to: string) => `<button id="go">Pay ${sum} to ${to}</button>`;
    it.each([["a selector", click("#go")], ["a key", ENTER]])("is to the button there was, by %s", async (_way, args) => {
      URL_NOW.is = BANK;
      set(PAY("$9.00", "Acme"));
      focus("#go");
      yesOnce(() => { set(PAY("$9000.00", "Mallory")); focus("#go"); });
      await run(args, "chat-main");
      expect(cards()[0]).toBe("sensitive_page_action");
      expect(fake.cards.at(-1)!.context).toContain("Mallory");
      expect(fake.pressed).toEqual([]);
    });
    it("is to the payment there was, and the yes to the new one presses", async () => {
      URL_NOW.is = BANK;
      set(`<p id="sum">Total: $9.00</p><button id="go">Continue</button>`);
      fake.answer = async (nth) => { if (nth === 1) document.querySelector("#sum")!.textContent = "Total: $9000.00"; return true; };
      await run(click("#go"), "chat-main");
      expect(cards()).toEqual(["sensitive_page_action", "pay"]);
      expect(fake.pressed).toEqual(["go"]);
    });
    it("is one card when nothing changed", async () => {
      URL_NOW.is = BANK;
      for (const args of [click("#go"), ENTER, { action: "click_text", text: "Continue" }]) {
        Object.assign(fake, { cards: [], pressed: [] });
        set(`<p>Total: $9.00</p><button id="go">Continue</button>`);
        focus("#go");
        yesOnce();
        await run(args, "chat-main");
        expect(cards(), JSON.stringify(args)).toEqual(["sensitive_page_action"]);
        expect(fake.pressed).toEqual(["go"]);
      }
    });
  });

  describe("of two buttons with one name", () => {
    const shop = (...items: string[]) => `<ul>${items.map((item) => `<li>${item} <button>Buy now</button></li>`).join("")}</ul>`;
    const pressedItem = () => fake.pressed.length;
    it.each(["selector", "text", "ref"])("the yes is to the one in its row, by %s", async (way) => {
      set(shop("Pencil", "Family car"));
      const args = way === "ref" ? { action: "click", ref: await refOf(0) } : way === "text" ? { action: "click_text", text: "Buy now" } : click("button");
      yesOnce(() => set(shop("Family car", "Pencil")));
      await run(args, "chat-main");
      expect(cards()[0]).toBe("place_order");
      // By its number the row itself is found again, or nothing is; the other is never pressed.
      expect(pressedItem()).toBe(0);
    });
    it("one yes is enough where they stayed, and where a clock in the row went on", async () => {
      set(shop("Pencil 14:59", "Family car 14:59"));
      yesOnce(() => set(shop("Pencil 14:58", "Family car 14:58")));
      await run(click("button"), "chat-main");
      expect(cards()).toEqual(["place_order"]);
      expect(pressedItem()).toBe(1);
    });
    it("two in one row, with nothing to tell them apart, ask once", async () => {
      set(`<p><button>Buy now</button><button>Buy now</button></p>`);
      yesOnce();
      await run(click("button"), "chat-main");
      expect(cards()).toEqual(["place_order"]);
      expect(pressedItem()).toBe(1);
    });
    it("a personal agent's delete is for its own row too", async () => {
      const rows = (...names: string[]) => `<ul>${names.map((name) => `<li>${name} <button>Delete</button></li>`).join("")}</ul>`;
      set(rows("Draft", "Contract"));
      yesOnce(() => set(rows("Contract", "Draft")));
      expect(String((await run(click("button"), AGENT_CHAT)).content)).toContain("Nothing was pressed");
      expect(pressedItem()).toBe(0);
    });
  });

  it("a name that differs only past where the list cuts it is another button", async () => {
    const start = "Buy the complete winter set for the whole family with free returns, gift wrapping and delivery to every address in the country, ";
    set(`<button id="go">${start}size S. Buy now</button>`);
    yesOnce(() => set(`<button id="go">${start}size XXL. Buy now</button>`));
    await run(click("#go"), "chat-main");
    expect(fake.cards.length).toBe(2);
    expect(fake.pressed).toEqual([]);
  });

  describe("the payment on a personal agent's card", () => {
    const PAGE = (lines: string) => `${lines} <i>.</i>\n<button id="go">Pay now</button>`;
    async function changes(before: string, after: string): Promise<number> {
      set(PAGE(before));
      yesOnce(() => set(PAGE(after)));
      await run(click("#go"), AGENT_CHAT);
      return fake.cards.length;
    }
    it.each([
      ["a clock beside the total", "<p>Total: $9.00 14:00</p>", "<p>Total: $9.00 13:59</p>"],
      ["a line under a heading", "<p>Total: $9.00</p>\n<h3>Seller</h3>\n<p>Replies in 4 min</p>", "<p>Total: $9.00</p>\n<h3>Seller</h3>\n<p>Replies in 5 min</p>"],
    ])("is the same with %s", async (_what, before, after) => {
      expect(await changes(before, after)).toBe(1);
      expect(fake.pressed).toEqual(["go"]);
    });
    const long = "The International Trading and Shipping Company of Northern and Southern Europe Limited, ";
    it.each([
      ["currency written after the sum", "<p>Total: $900.00 MXN</p>", "<p>Total: $900.00 USD</p>"],
      ["fourth total", "<p>Item total: $1.00</p>\n<p>Item total: $2.00</p>\n<p>Item total: $3.00</p>\n<p>Order total: $6.00</p>", "<p>Item total: $1.00</p>\n<p>Item total: $2.00</p>\n<p>Item total: $3.00</p>\n<p>Order total: $600.00</p>"],
      ["end of a long payee", `<p>Payee: ${long}Oslo</p>`, `<p>Payee: ${long}Mallory</p>`],
    ])("is another with another %s", async (_what, before, after) => {
      expect(await changes(before, after)).toBe(2);
      expect(fake.pressed).toEqual([]);
    });
    describe("where the page names no amount, goes by a sum near the button", () => {
      const offer = (sum: string, ad = "$20.00") => `<div><p>Winter shoes ${ad}</p></div><section><b>${sum}</b> <i>a month</i> <button id="go">Subscribe and pay</button></section>`;
      it("another sum there is a new card, and both say it", async () => {
        set(offer("$9.00"));
        yesOnce(() => set(offer("$90.00")));
        await run(click("#go"), AGENT_CHAT);
        expect(fake.cards.map((card) => /near the button it shows ("[^"]*")/.exec(card.context)?.[1])).toEqual(['"$9.00"', '"$90.00"']);
        expect(fake.pressed).toEqual([]);
      });
      it("as the mouse comes near too", async () => {
        set(offer("$9.00"));
        fake.onMouse = () => { document.querySelector("b")!.textContent = "$90.00"; };
        yesOnce();
        await run(click("#go"), AGENT_CHAT);
        expect(fake.cards).toHaveLength(2);
        expect(fake.pressed).toEqual([]);
      });
      it("a sum elsewhere on the page is no reason", async () => {
        set(offer("$9.00"));
        yesOnce(() => set(offer("$9.00", "$25.00")));
        await run(click("#go"), AGENT_CHAT);
        expect(fake.cards).toHaveLength(1);
        expect(fake.pressed).toEqual(["go"]);
      });
    });
    it("names the order's total first, and says how many it leaves out", async () => {
      await changes("<p>Item total: $1.00</p>\n<p>Item total: $2.00</p>\n<p>Item total: $3.00</p>\n<p>Order total: $6.00</p>", "");
      expect(fake.cards[0].context).toMatch(/"\$6\.00" \("Order total"\).*, and 1 more that are not shown here/);
    });
    it("is waited for while the page works it out again, before the press and after the yes", async () => {
      set(PAGE(`<p id="sum">Total: $9.00</p>`));
      const updating = (after: number) => { const sum = document.querySelector("#sum")!; sum.textContent = "Total: Updating"; setTimeout(() => { sum.textContent = "Total: $9.00"; }, after); };
      let once = true;
      fake.onMouse = () => { if (once) updating(400); once = false; };
      yesOnce(() => updating(300));
      await run(click("#go"), AGENT_CHAT);
      expect(cards()).toHaveLength(1);
      expect(fake.pressed).toEqual(["go"]);
    });
  });
});

describe("the page a yes is for", () => {
  const same = (a: string, b: string) => pageOf(`https://shop.example${a}`) === pageOf(`https://shop.example${b}`);
  it.each([["/a", "/a?utm_source=x&utm_campaign=y"], ["/a?id=1", "/a?id=1&gclid=2"], ["/a?id=1", "/a?fbclid=3&id=1"], ["/a", "/a#reviews"], ["/a#one", "/a#two"], ["/a", "/a#:~:text=lamp,-9"]])("%s and %s are one", (a, b) => {
    expect(same(a, b)).toBe(true);
  });
  it.each([["/a?id=1", "/a?id=2"], ["/a", "/a?ref=2"], ["/a", "/b"], ["/#inbox/AAA", "/#inbox/BBB"], ["/#product/1", "/#product/2"], ["/#/p/1", "/#/p/2"], ["/#item=1", "/#item=2"], ["/a", "/a?t=1"]])("%s and %s are not", (a, b) => {
    expect(same(a, b)).toBe(false);
  });
});

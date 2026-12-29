// What a tab's own list of pages says about the page that opened it. The
// browser's side of it is in test/browser-money-press-pages.test.ts.
import { beforeEach, describe, expect, it } from "vitest";
import { OPENER_STEP, _resetPaymentMemoryForTest, noteSteps, pageUnread } from "./payment-memory.js";
import type { TabStep } from "./isolated-read.js";

const SHOP = "https://shop.test/basket";
const PAYPAL = "https://www.paypal.com/checkoutnow";
const opener: TabStep = { id: OPENER_STEP, url: SHOP, led: false, now: false };
const step = (id: number, url: string, rest: Partial<TabStep> = {}): TabStep => ({ id, url, led: true, now: false, ...rest });
const remembered = (steps: TabStep[]): string | null => {
  noteSteps("chat-opener", "view-1", steps);
  return pageUnread("chat-opener", "view-2", SHOP).why;
};

describe("the page that opened a tab a payment page is in", () => {
  beforeEach(() => _resetPaymentMemoryForTest());

  it("led to it when the tab went straight there", () => {
    expect(remembered([opener, step(1, PAYPAL, { now: true })])).toContain("shop.test led to a payment page");
  });

  it("did not when the tab was on another site first, or was given the address", () => {
    expect(remembered([opener, step(1, "https://news.test/a"), step(2, PAYPAL, { now: true })])).toBeNull();
    expect(remembered([opener, step(1, PAYPAL, { led: false, now: true })])).toBeNull();
  });
});

describe("the way on from a payment page", () => {
  beforeEach(() => _resetPaymentMemoryForTest());
  const SEARCH = "https://search.test/?q=shoes", BANK = "https://acs-one.test/code";
  let tabs = 0;
  /** The sites asked about once the tab's pages have led it through `way`. */
  const asked = (...way: string[]): string[] => {
    const chat = `chat-${++tabs}`, tab = `view-${tabs}`;
    way.forEach((_, last) => noteSteps(chat, tab, way.slice(0, last + 1).map((url, i) => step(i + 1, url, { led: i > 0, now: i === last }))));
    return [...new Set(way)].filter((url) => !url.startsWith(PAYPAL) && pageUnread(chat, "view-other", url).why);
  };

  // The list can't tell the search the shop was found in from a shop's own page
  // past a gateway, so the way back into it is asked about once more.
  it("goes on into the search the shop was found in, when the shop leads back to it", () => {
    expect(asked(SEARCH, SHOP, PAYPAL, SHOP, SEARCH)).toEqual([SEARCH, SHOP]);
    expect(asked(SEARCH, SHOP, PAYPAL, BANK, SHOP, SEARCH)).toEqual([SEARCH, SHOP, BANK]);
    expect(asked(SEARCH, SHOP, PAYPAL, BANK, `${PAYPAL}?token=2`, SHOP, SEARCH)).toEqual([SEARCH, SHOP, BANK]);
  });

  const GATEWAY = "https://pay-gateway.test/session", LOGIN = "https://login.test/authorize";
  it.each([
    ["a gateway", [SHOP, GATEWAY, PAYPAL, GATEWAY, SHOP]],
    ["a gateway, back to another page of the shop's", [SHOP, GATEWAY, PAYPAL, GATEWAY, "https://shop.test/review"]],
    ["a sign-in", [SHOP, LOGIN, PAYPAL, LOGIN, SHOP]],
    ["a sign-in and a gateway", [SHOP, LOGIN, GATEWAY, PAYPAL, GATEWAY, LOGIN, SHOP]],
    ["a bank's page", [SHOP, BANK, PAYPAL, BANK, SHOP]],
    ["a gateway the bank follows", [SHOP, GATEWAY, PAYPAL, BANK, GATEWAY, SHOP]],
  ])("goes on to the shop past %s the tab went to PayPal through", (_what, way) => {
    expect(asked(...way)).toContain(way.at(-1));
  });

  const INDEX = "https://shop.test/index.php?route=", APP = "https://shop.test/co#";
  it.each([
    ["on another query of the same page", [`${INDEX}cart`, GATEWAY, PAYPAL, GATEWAY, `${INDEX}confirm`]],
    ["on another part of the same page", [`${APP}cart`, GATEWAY, PAYPAL, GATEWAY, `${APP}confirm`]],
    ["on the basket, and on to the last page", [`${INDEX}cart`, GATEWAY, PAYPAL, GATEWAY, `${INDEX}cart`, `${INDEX}confirm`]],
    ["on the basket, and on through another to the last page", [`${INDEX}cart`, GATEWAY, PAYPAL, GATEWAY, `${INDEX}cart`, `${INDEX}address`, `${INDEX}confirm`]],
  ])("goes on to a shop the tab comes back to %s", (_what, way) => {
    expect(asked(...way)).toContain(way.at(-1));
  });

  it("goes on past a bank the tab had been on earlier, to the shop", () => {
    expect(asked(BANK, SHOP, PAYPAL, BANK, SHOP)).toEqual([BANK, SHOP]);
    expect(asked(BANK, SHOP, PAYPAL, BANK, "https://acs-two.test/code", SHOP)).toEqual([BANK, SHOP]);
  });

  it("begins again with the shop's next payment", () => {
    const OTHER = "https://other.test/basket";
    expect(asked(OTHER, SHOP, PAYPAL, SHOP, OTHER, `${PAYPAL}?token=2`, BANK, OTHER)).toEqual([OTHER, SHOP, BANK]);
  });
});

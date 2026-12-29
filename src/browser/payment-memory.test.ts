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
  /** The sites asked about once the tab has been led through `urls`, pressed on at every page. */
  const asked = (...urls: string[]): string[] => {
    const chat = `chat-${++tabs}`, tab = `view-${tabs}`;
    urls.forEach((_, last) => noteSteps(chat, tab, urls.slice(0, last + 1).map((url, i) => step(i + 1, url, { led: i > 0, now: i === last }))));
    return [...new Set(urls)].filter((url) => !url.startsWith(PAYPAL) && pageUnread(chat, "view-other", url).why);
  };

  it("ends at the shop the tab paid from: a link there to a site it was on before is not the payment's", () => {
    expect(asked(SEARCH, SHOP, PAYPAL, SHOP, SEARCH)).toEqual([SHOP]);
    expect(asked(SEARCH, SHOP, PAYPAL, BANK, SHOP, SEARCH)).toEqual([SHOP, BANK]);
  });

  it("ends there too when the payment company's page comes twice, before and after the bank's", () => {
    expect(asked(SEARCH, SHOP, PAYPAL, BANK, `${PAYPAL}?token=2`, SHOP, SEARCH)).toEqual([SHOP, BANK]);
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

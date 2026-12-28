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

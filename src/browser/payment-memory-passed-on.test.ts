// A chat that goes on from another, a linked chat or a worker asks after a
// payment page as the first one does, for as long as the first one would.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AFTER_CARD_MS, notePaymentBegun, paidBefore, passOnPaymentSites, _resetPaymentMemoryForTest } from "./payment-memory.js";

const SHOP = "https://shop.test/review", OTHER = "https://other.test/review";
beforeEach(() => { _resetPaymentMemoryForTest(); vi.useFakeTimers({ now: 1_000_000 }); });
afterEach(() => { vi.useRealTimers(); });

describe("the sites a session paid on, passed on", () => {
  it("a fork right after a payment page still asks, and the half hour is not begun again", () => {
    notePaymentBegun("first", SHOP);
    vi.advanceTimersByTime(AFTER_CARD_MS - 1_000);
    passOnPaymentSites("first", "fork");
    expect(paidBefore("fork", SHOP)).toContain("shop.test led to a payment page");
    vi.advanceTimersByTime(1_000);
    expect(paidBefore("fork", SHOP)).toBeNull();
  });

  it("a later payment in one is not in the other", () => {
    notePaymentBegun("first", SHOP);
    passOnPaymentSites("first", "fork");
    notePaymentBegun("fork", OTHER);
    expect(paidBefore("first", OTHER)).toBeNull();
    notePaymentBegun("first", "https://third.test/");
    expect(paidBefore("fork", "https://third.test/")).toBeNull();
  });

  it("of a site both know the later time stands, whichever way it is passed on", () => {
    for (const [from, to] of [["old", "new"], ["new", "old"]]) {
      _resetPaymentMemoryForTest();
      notePaymentBegun("old", SHOP);
      vi.advanceTimersByTime(60_000);
      notePaymentBegun("new", SHOP);
      passOnPaymentSites(from, to);
      vi.advanceTimersByTime(AFTER_CARD_MS - 1_000);
      expect(paidBefore(to, SHOP), `${from} to ${to}`).not.toBeNull();
    }
  });

  it("the most recent are kept when there are too many, and nothing is lost to nothing", () => {
    for (let i = 0; i < 50; i++) { notePaymentBegun("first", `https://shop${i}.test/`); vi.advanceTimersByTime(1); }
    notePaymentBegun("fork", SHOP);
    passOnPaymentSites("first", "fork");
    expect(paidBefore("fork", "https://shop0.test/")).toBeNull();
    expect(paidBefore("fork", SHOP)).not.toBeNull();
    passOnPaymentSites("nobody", "fork");
    passOnPaymentSites("fork", "fork");
    expect(paidBefore("fork", SHOP)).not.toBeNull();
  });
});

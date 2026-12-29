// A chat and its workers drive one browser: where one of them went through a
// payment page, the shop's last button asks for each of them, for as long as it
// would have, and for a chat's own browser nobody else's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AFTER_CARD_MS, notePaymentBegun, paidBefore, _resetPaymentMemoryForTest } from "../browser/payment-memory.js";
import { _resetSessionOwnerRegistry } from "../browser/session-owner-registry.js";
import { bindDelegatedSessionLineage, returnSessionLineage } from "./delegated-session-lineage.js";

const SHOP = "https://shop.test/review";
beforeEach(() => { _resetPaymentMemoryForTest(); _resetSessionOwnerRegistry(); vi.useFakeTimers({ now: 1_000_000 }); });
afterEach(() => { vi.useRealTimers(); _resetSessionOwnerRegistry(); });

describe("a payment page a worker went through", () => {
  it("is known to the chat whose browser it drives while the worker still runs, and to its other workers", () => {
    bindDelegatedSessionLineage("op-one", "chat-a");
    bindDelegatedSessionLineage("op-two", "chat-a");
    notePaymentBegun("op-one", SHOP);
    expect(paidBefore("chat-a", SHOP)).toContain("shop.test led to a payment page");
    expect(paidBefore("op-two", SHOP)).not.toBeNull();
    expect(paidBefore("chat-b", SHOP)).toBeNull();
  });

  it("goes back with what a chat of its own browser did, and the half hour is not begun again", () => {
    notePaymentBegun("linked", SHOP);
    vi.advanceTimersByTime(AFTER_CARD_MS - 1_000);
    expect(paidBefore("chat-a", SHOP)).toBeNull();
    returnSessionLineage("linked", "chat-a");
    expect(paidBefore("chat-a", SHOP)).not.toBeNull();
    vi.advanceTimersByTime(1_000);
    expect(paidBefore("chat-a", SHOP)).toBeNull();
  });

  it("what the chat pays later is known to a worker of its own already at work", () => {
    bindDelegatedSessionLineage("op-one", "chat-a");
    notePaymentBegun("chat-a", SHOP);
    expect(paidBefore("op-one", SHOP)).not.toBeNull();
  });
});

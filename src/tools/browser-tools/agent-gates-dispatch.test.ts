// The browser tool itself, for a personal agent on a site in another language:
// one press of a button the app cannot read is one question, whichever of the
// two gates raised it, and the page is asked what a selector finds.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({
  approval: vi.fn<(req: { toolName: string }) => Promise<{ approved: boolean }>>(async () => ({ approved: true })),
  manager: {} as Record<string, unknown>,
}));
vi.mock("../../browser/index.js", () => ({
  getBrowserManager: () => seam.manager,
  closeBrowser: vi.fn(),
  withBrowserLock: (_sid: string, fn: () => Promise<unknown>) => fn(),
  resetWedgedBrowser: vi.fn(async () => "soft-recovered"),
  BrowserWedgeError: class BrowserWedgeError extends Error {},
}));
vi.mock("../../approval-manager.js", () => ({ getApprovalManager: () => ({ requestApprovalDetailed: seam.approval }) }));

import { AGENT_CHAT, bindTestAgent } from "./agent-binding.test-helper.js";
import { approvedAsNamedOnly } from "../../browser/single-press.js";
import { createBrowserTools } from "./index.js";

let release: () => void;
const press = (args: Record<string, unknown>, sessionId = AGENT_CHAT) =>
  createBrowserTools(() => sessionId)[0].execute({ action: "click", ...args, _sessionId: sessionId, _onEvent: () => {} });

beforeEach(() => { release = bindTestAgent({ freed: [], trusted: false }); seam.approval.mockClear(); });
afterEach(() => release());

describe("a personal agent pressing a button the app cannot read", () => {
  const clicked = vi.fn(async () => ({ ok: true, text: "clicked" }));
  const open = (takesCard: boolean) => {
    clicked.mockClear();
    Object.assign(seam.manager, {
      getCurrentUrl: () => "https://shop.example/a", fingerprint: async () => "fp", clickByRef: clicked, click: async () => { await clicked(); return "Clicked"; },
      observe: async () => ({ title: "", crossOriginIframes: [], page: { lang: "ru", takesCard, frames: [] }, currentRefs: [{ id: 7, name: "Удалить", role: "button", tag: "BUTTON", type: "submit" }] }),
      controlAt: async () => ({ tag: "BUTTON", type: "submit", role: "", name: "Удалить", lang: "ru" }),
    });
  };

  it.each([[true, "browser.press_unread_button"], [false, "browser.agent_commit"]])("asks once (page takes a card: %s)", async (takesCard, toolName) => {
    open(takesCard);
    for (const args of [{ ref: 7 }, { selector: ".x" }]) {
      seam.approval.mockClear();
      await press(args);
      expect(seam.approval.mock.calls.map(([card]) => card.toolName)).toEqual([toolName]);
    }
    expect(clicked).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["ru", "Оформить заказ", ["browser.press_unread_button"]], ["fr", "Complete purchase", ["browser.place_order"]],
    // A kind read in English is asked for by the agent's own rule too, as it always was.
    ["en", "Buy now 購入", ["browser.press_unread_button", "browser.agent_commit"]], ["en", "Buy now", ["browser.place_order", "browser.agent_commit"]],
  ])("has the order card's yes stand for the name it cannot read (lang=%s: %s)", async (lang, name, cards) => {
    open(true);
    const refs = [{ id: 7, name, role: "button", tag: "BUTTON", type: "submit" }];
    seam.manager.observe = async () => ({ title: "", crossOriginIframes: [], page: { lang, takesCard: true, frames: [] }, currentRefs: refs });
    await press({ ref: 7 });
    expect(seam.approval.mock.calls.map(([card]) => card.toolName)).toEqual(cards);
    expect(clicked).toHaveBeenCalledOnce();
  });

  it("does not press it on a no", async () => {
    open(false);
    seam.approval.mockResolvedValueOnce({ approved: false });
    expect((await press({ ref: 7 })).status).toBe("declined");
    expect(clicked).not.toHaveBeenCalled();
  });

  it("is not asked about in the main chat on a page that takes no card", async () => {
    open(false);
    await press({ ref: 7 }, "chat-main");
    expect(seam.approval).not.toHaveBeenCalled();
    expect(clicked).toHaveBeenCalledOnce();
  });
});

describe("the press after a yes on a card", () => {
  const asNamedAfter = async (sessionId: string, name: string, args: Record<string, unknown> = {}) => {
    let asNamed: boolean | null = null;
    Object.assign(seam.manager, {
      getCurrentUrl: () => "https://shop.example/a", fingerprint: async () => "fp",
      clickByRef: async () => { asNamed = approvedAsNamedOnly(); return { ok: true, text: "clicked" }; },
      observe: async () => ({ title: "", crossOriginIframes: [], page: { lang: "en", takesCard: false, frames: [] }, currentRefs: [{ id: 7, name, role: "button", tag: "BUTTON", type: "submit" }] }),
    });
    await press({ ref: 7, ...args }, sessionId);
    return asNamed;
  };

  it("is for the control named on it, and one without a card is not bound", async () => {
    expect(await asNamedAfter("chat-main", "Buy now")).toBe(true);
    expect(await asNamedAfter(AGENT_CHAT, "Delete")).toBe(true);
    expect(await asNamedAfter("chat-main", "Delete")).toBe(false);
    expect(await asNamedAfter(AGENT_CHAT, "Continue")).toBe(false);
  });

  it("and so is one the user approved in the inbox", async () => {
    expect(await asNamedAfter(AGENT_CHAT, "Delete", { _userGrant: "g1" })).toBe(true);
    expect(await asNamedAfter("chat-main", "Buy now", { _userGrant: "g1" })).toBe(true);
  });
});

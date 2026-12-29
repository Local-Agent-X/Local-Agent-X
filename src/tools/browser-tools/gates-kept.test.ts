// What the gates in front of a press ask about where a control the app cannot
// read plays no part: the order card in every chat, English names for a personal
// agent, and Enter and Space for everyone. The answers are those the gates gave
// before a personal agent was asked about names it cannot read, written down
// from that version; an entry that changes is a changed rule.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({ manager: {} as Record<string, unknown>, pressed: 0 }));
vi.mock("../../browser/index.js", () => ({
  getBrowserManager: () => seam.manager, closeBrowser: vi.fn(), withBrowserLock: (_sid: string, fn: () => Promise<unknown>) => fn(),
  resetWedgedBrowser: vi.fn(async () => "cdp-reset"), BrowserWedgeError: class BrowserWedgeError extends Error {},
}));
vi.mock("../../approval-manager.js", () => ({ getApprovalManager: () => ({ requestApprovalDetailed: async () => ({ approved: true }) }) }));

import type { ToolRisk } from "../../autonomy/risk.js";
import { AGENT_RUN, bindTestAgent } from "./agent-binding.test-helper.js";
import { agentCommitGate } from "./agent-gates.js";
import { createBrowserTools } from "./index.js";
import { purchaseGate } from "./purchase-guard.js";

const SITE = "https://www.shop.example/a";
const allowed: { freed: ToolRisk[]; trusted: boolean } = { freed: [], trusted: false };
let release: () => void;
beforeEach(() => { allowed.freed = []; allowed.trusted = false; release = bindTestAgent(allowed); });
afterEach(() => release());

type Ref = Record<string, unknown>;
const button = (name: string, over: Ref = {}): Ref => ({ id: 7, name, role: "button", tag: "BUTTON", type: "submit", ...over });
const link = (name: string, over: Ref = {}): Ref => button(name, { role: "link", tag: "A", type: "", ...over });
const field = (name: string): Ref => ({ id: 1, name, role: "textbox", tag: "INPUT", type: "text" });
const PRESSES: Array<[string, (name: string) => [string, Record<string, unknown>]]> = [
  ["ref", () => ["click", { ref: 7 }]], ["text", (name) => ["click_text", { text: name }]], ["act", (name) => ["act", { text: `click ${name}` }]],
  ["Enter", () => ["press", { key: "Enter" }]], ["Space", () => ["press", { key: "Space" }]], ["Shift+Enter", () => ["press", { key: "Shift+Enter" }]], ["Ctrl+Enter", () => ["press", { key: "Control+Enter" }]],
];
const look = (lang: string, takesCard: boolean, refs: Ref[]) => async () => ({ currentRefs: refs as never, page: { lang, takesCard, frames: [] } });

describe("the order card, in the main chat", () => {
  const order = async (lang: string, takesCard: boolean, ref: Ref) => {
    const asked: string[] = [];
    for (const [how, press] of PRESSES) {
      const [action, args] = press(String(ref.name));
      const { kind } = await purchaseGate(action, args, SITE, "chat-main", () => {}, look(lang, takesCard, [field("Name"), ref]));
      if (kind !== "none") asked.push(`${how}:${kind}`);
    }
    return asked.join(" ");
  };
  const ORDER = "ref:order text:order act:order Enter:order Space:order Shift+Enter:order";
  const UNREAD = "ref:unread text:unread act:unread Enter:unread Space:unread Shift+Enter:unread";

  it.each([
    ["en", true, button("Place your order"), ORDER], ["en", false, button("Buy now"), ORDER], ["en", true, link("Buy now"), ORDER],
    ["en", true, button("Continue"), ""], ["en", true, button("Accept all cookies"), ""], ["", true, button("Commander"), ""],
    ["ru", true, button("Оформить заказ"), UNREAD], ["fr", true, button("Commander"), UNREAD], ["en", true, button("購入する"), UNREAD],
    ["ru", true, link("Новости", { leaves: true }), UNREAD], ["ru", false, button("Оформить заказ"), ""], ["fr", false, button("Supprimer"), ""],
  ] as const)("lang=%j, takes a card: %s, %j", async (lang, takesCard, ref, asks) => { expect(await order(lang, takesCard, ref)).toBe(asks); });
});

describe("a personal agent and English names", () => {
  // Through the browser tool: paying is asked about by the money gate, the rest by
  // the agent's own, and what is asked about is not pressed.
  const asks = async (name: string, over: Ref = {}) => {
    const asked: string[] = [];
    const press1 = async () => { seam.pressed++; return { ok: true, text: "pressed" }; };
    let changes = 0;
    seam.manager = {
      getCurrentUrl: () => SITE, fingerprint: async () => `fp-${++changes}`, controlAt: async () => null, clickByRef: press1, clickByText: press1, pressKey: async () => (await press1()).text,
      observe: async () => ({ title: "", crossOriginIframes: [], ...(await look("en", false, [field("Name"), button(name, over)])()) }),
    };
    for (const [how, press] of PRESSES) {
      const [action, args] = press(name);
      seam.pressed = 0;
      const { status, content } = await createBrowserTools(() => AGENT_RUN)[0].execute({ action, ...args, _sessionId: AGENT_RUN });
      expect(seam.pressed, `${how} ${name}`).toBe(status === "blocked" || /^(?:Say what to click|'text' parameter is required)/.test(String(content)) ? 0 : 1);
      if (status === "blocked") asked.push(how);
    }
    return asked.join(" ");
  };

  it.each([
    ["Accept all cookies", "ref text"], ["Apply filters", "ref text"], ["Confirm post code", "ref text act"], ["Accept invite", "ref text act"], ["Accept and pay", "ref text act"],
    ["Confirm delete", "ref text act"], ["Delete", "ref text act"], ["Pay now", "ref text act Enter Space Shift+Enter"], ["Submit", "ref text act"],
    ["Send", "ref text act Enter Space Ctrl+Enter"], ["Post", "ref text act Enter Space Ctrl+Enter"],
    ["Read our latest blog post", "text act"], ["Should you rent or buy?", "text act"], ["Save and send", "text act"], ["Continue", ""], ["Search", ""], ["Send feedback", ""],
  ])("%s", async (name, asked) => { expect(await asks(name)).toBe(asked); });

  it.each([
    ["Accept all cookies", ""], ["Apply filters", ""], ["Confirm post code", "act"], ["Accept invite", "act"], ["Accept and pay", "act"], ["Submit", ""], ["Delete", "ref text act"],
  ])("on a site it is trusted to work on: %s", async (name, asked) => {
    allowed.trusted = true;
    expect(await asks(name)).toBe(asked);
  });

  it("set free to submit: only what else a name begins with, or an instruction says", async () => {
    allowed.freed = ["network-write"];
    expect([await asks("Accept and pay"), await asks("Submit"), await asks("Pay now")]).toEqual(["act", "", "ref text act Enter Space Shift+Enter"]);
  });

  it("reads an id, a selector and page script as it did", async () => {
    const gate = async (action: string, args: Record<string, unknown>) => (await agentCommitGate(action, args, SITE, AGENT_RUN, undefined, look("en", false, [])))?.status;
    expect(await asks("", { ids: { id: "delete-account" } })).toBe("ref");
    expect(await gate("click", { selector: "button.delete-account" })).toBe("blocked");
    expect(await gate("click", { selector: "button.primary" })).toBeUndefined();
    expect(await gate("evaluate", { script: "document.forms[0].submit()" })).toBe("blocked");
    expect(await gate("act", { text: "fill message with please send the report" })).toBe("blocked");
  });
});

it("a personal agent is not asked about Enter or Space for a button it cannot read", async () => {
  for (const key of ["Enter", "Space", "Shift+Enter", "Control+Enter"]) {
    expect(await agentCommitGate("press", { key }, SITE, AGENT_RUN, undefined, look("ru", false, [field("Имя"), button("Удалить")])), key).toBeNull();
  }
});

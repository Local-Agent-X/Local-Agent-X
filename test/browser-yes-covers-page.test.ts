// @vitest-environment happy-dom
/**
 * A yes covers the button, the page and the payment its card showed: one case for
 * each, on both backends, with no browser needed (helpers/fake-press-page.ts), so
 * none of them can be skipped. All the ways and pages are in browser-yes-covers.test.ts.
 * A worker's payment page is in src/canonical-loop/delegated-payment-pages.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/browser/stability.js", async () => (await import("./helpers/fake-press-page.js")).stability());
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/fake-press-page.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/fake-press-page.js")).isolatedRead(original));
vi.mock("../src/browser/index.js", async () => (await import("./helpers/fake-press-page.js")).backends());
vi.mock("../src/approval-manager.js", async () => (await import("./helpers/fake-press-page.js")).approvals());

import { _resetPressGuardForTest } from "../src/browser/press-guard.js";
import { ownerYes } from "../src/tool-execution/owner-yes.test-helper.js";
import { AGENT_CHAT, bindTestAgent } from "../src/tools/browser-tools/agent-binding.test-helper.js";
import { createBrowserTools } from "../src/tools/browser-tools/index.js";
import { _resetMoneyPressGateForTest } from "../src/tools/browser-tools/money-press-gate.js";
import { _resetPurchaseGuardForTest } from "../src/tools/browser-tools/purchase-guard.js";
import { fake, FAKE_BROWSERS, layOut, URL_NOW } from "./helpers/fake-press-page.js";

const run = (args: Record<string, unknown>, sessionId = AGENT_CHAT) => createBrowserTools(() => sessionId)[0].execute({ ...args, _sessionId: sessionId, _onEvent: () => {} });
const click = (selector: string) => ({ action: "click", selector });
const set = (html: string) => { document.body.innerHTML = html; };
const cards = () => fake.cards.map((card) => card.toolName);
/** Yes to the first card, after `meanwhile`; no to any other. */
const yesOnce = (meanwhile: () => void = () => {}) => { fake.answer = async (nth) => { if (nth === 1) meanwhile(); return nth === 1; }; };

let release: () => void;
beforeEach(() => { layOut(); _resetPressGuardForTest(); _resetPurchaseGuardForTest(); _resetMoneyPressGateForTest(); release = bindTestAgent({ freed: [], trusted: false }); });
afterEach(() => release());

describe.each(Object.keys(FAKE_BROWSERS))("in %s", (browser) => {
  beforeEach(async () => { fake.manager = await FAKE_BROWSERS[browser](); });

  it("a yes for one site does not press the same button on another", async () => {
    set(`<button id="go">Buy now</button>`);
    yesOnce(() => { URL_NOW.is = "https://other.test/a"; });
    await run(click("#go"), "chat-main");
    expect(cards()).toEqual(["browser.place_order", "browser.place_order"]);
    expect(fake.cards[1].context).toContain("other.test");
    expect(fake.pressed).toEqual([]);
  });

  it("a yes from the inbox does not press what the button reads by then", async () => {
    const inbox = { ...click("#go"), _callContext: "cron", _toolCallId: "tc-1" };
    const yes = { ...inbox, _userGrant: ownerYes([{ kind: "profile", risk: "external-comms" }]) };
    set(`<button id="go">Send to Bob</button>`);
    expect(String((await run(inbox)).metadata?.needsUser)).toContain("Send to Bob");
    set(`<button id="go">Send to all 4000 customers</button>`);
    expect(String((await run(yes)).metadata?.needsUser)).toContain("Send to all 4000 customers");
    expect(fake.pressed).toEqual([]);
    await run(yes);
    expect(fake.pressed).toEqual(["go"]);
  });

  it("a yes given before the button was there does not press what came", async () => {
    set("<p>Loading</p>");
    yesOnce(() => set(`<button id="b" class="send">Delete everything</button>`));
    expect((await run(click(".send"))).isError).toBe(true);
    expect(cards()).toEqual(["browser.agent_commit"]);
    expect(fake.pressed).toEqual([]);
  });

  it("a key on a bank's page is one card about the money", async () => {
    URL_NOW.is = "https://www.chase.com/transfer";
    set(`<p>Total: $98.10</p><button id="go">Pay now</button>`);
    document.querySelector<HTMLElement>("#go")!.focus();
    yesOnce();
    await run({ action: "press", key: "Enter" });
    expect(fake.cards).toHaveLength(1);
    expect(fake.cards[0].context).toContain('"Pay now"');
    expect(fake.pressed).toEqual(["go"]);
  });

  it("another amount as the mouse comes near is a new card", async () => {
    set(`<p id="sum">Total due: $9.00</p><button id="go">Pay now</button>`);
    fake.onMouse = () => { document.querySelector("#sum")!.textContent = "Total due: $900.00"; };
    yesOnce();
    await run(click("#go"));
    expect(fake.cards.map((card) => /Amount: ("[^"]*")/.exec(card.context)?.[1])).toEqual(['"$9.00"', '"$900.00"']);
    expect(fake.pressed).toEqual([]);
  });
});

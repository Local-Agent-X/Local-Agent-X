// @vitest-environment happy-dom
/**
 * A yes from the inbox is to what its item named. When that is not known any more,
 * the app having been restarted since, it is asked again. On both backends
 * (helpers/fake-press-page.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/browser/stability.js", async () => (await import("./helpers/fake-press-page.js")).stability());
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/fake-press-page.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/fake-press-page.js")).isolatedRead(original));
vi.mock("../src/browser/index.js", async () => (await import("./helpers/fake-press-page.js")).backends());
vi.mock("../src/approval-manager.js", async () => (await import("./helpers/fake-press-page.js")).approvals());

import { _resetPressGuardForTest } from "../src/browser/press-guard.js";
import { ownerYes } from "../src/tool-execution/owner-yes.test-helper.js";
import { readAskRecords } from "../src/tool-execution/standing-asks.js";
import { AGENT_CHAT, bindTestAgent } from "../src/tools/browser-tools/agent-binding.test-helper.js";
import { createBrowserTools } from "../src/tools/browser-tools/index.js";
import { _resetMoneyPressGateForTest } from "../src/tools/browser-tools/money-press-gate.js";
import { _resetPurchaseGuardForTest } from "../src/tools/browser-tools/purchase-guard.js";
import { fake, FAKE_BROWSERS, layOut, URL_NOW } from "./helpers/fake-press-page.js";

const inbox = { action: "click", selector: "#go", _callContext: "cron", _toolCallId: "tc-1" };
const run = async (session: string, more: Record<string, unknown> = {}) => (await createBrowserTools(() => session)[0].execute({ ...inbox, ...more, _sessionId: session, _onEvent: () => {} })).metadata ?? {};
const set = (name: string) => { document.body.innerHTML = `<button id="go">${name}</button>`; };
const yesTo = (...parked: Array<Record<string, unknown>>) => ({ _userGrant: ownerYes(readAskRecords(parked.flatMap((each) => [each.needsUserAsk].flat()))!) });
const restart = () => _resetMoneyPressGateForTest();

let release: () => void;
beforeEach(() => { layOut(); _resetPressGuardForTest(); _resetPurchaseGuardForTest(); restart(); release = bindTestAgent({ freed: [], trusted: false }); });
afterEach(() => release());

describe.each(Object.keys(FAKE_BROWSERS))("in %s", (browser) => {
  beforeEach(async () => { fake.manager = await FAKE_BROWSERS[browser](); });
  it.each([["Order 1001", "Order 1002"], ["Order 1001 $9.00", "Order 2001 $900.00"], ["Order 7, 3 left", "Order 7, 2 left"]])("a yes to Delete in the row %j is not one in %j", async (was, now) => {
    const rows = (first: string) => { document.body.innerHTML = `<ul><li>${first} <button id="go">Delete</button></li><li>Order 5 <button>Delete</button></li></ul>`; };
    rows(was);
    const parked = await run(AGENT_CHAT);
    rows(now);
    expect((await run(AGENT_CHAT, yesTo(parked))).needsUser).toBeTruthy();
    expect(fake.pressed).toEqual([]);
    await run(AGENT_CHAT, yesTo(parked));
    expect(fake.pressed).toEqual(["go"]);
  });
  describe.each([
    ["on a bank's page", "cron-bank", "https://www.chase.com/transfer", "Pay $9.00 to Acme", "Pay $9000.00 to Mallory"],
    ["for a personal agent's message", AGENT_CHAT, "https://mail.test/bob", "Send to Bob", "Send to all 4000 customers"],
    ["for an order", "cron-shop", "https://shop.example/a", "Buy now: one lamp", "Buy now: 40 lamps"],
  ])("%s", (_what, session, url, was, now) => {
    it("the yes presses the button it was for", async () => {
      URL_NOW.is = url;
      set(was);
      const parked = await run(session);
      expect(parked.needsUser).toBeTruthy();
      // One more question may follow the page's own.
      let result = await run(session, yesTo(parked));
      if (result.needsUser) result = await run(session, yesTo(parked, result));
      expect(result.needsUser).toBeUndefined();
      expect(fake.pressed).toEqual(["go"]);
    });
    it.each([["another button", now], ["the same one", was]])("and after a restart nothing, but asks again: %s", async (_which, name) => {
      URL_NOW.is = url;
      set(was);
      const parked = await run(session);
      restart();
      set(name);
      const again = await run(session, yesTo(parked));
      expect(again.needsUser).toBeTruthy();
      expect(fake.pressed).toEqual([]);
      // The new item is known, and its yes goes through.
      let result = await run(session, yesTo(parked, again));
      if (result.needsUser) result = await run(session, yesTo(parked, again, result));
      expect(fake.pressed).toEqual(["go"]);
    });
  });
});

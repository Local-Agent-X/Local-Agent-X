// Every press the browser tool makes is judged on what it lands on, at the
// moment it lands, and one that can pay waits for the owner. Each case here
// drives the tool itself against real pages in a real headless Chromium, once
// through each backend: external Chrome (Playwright), and the in-app view with
// the desktop bridge played by the same Chromium.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/money-press-seam.js")).isolatedRead(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { cardWords } from "../src/tool-execution/card-words.js";
import { PAGE_WRITE_ACTIONS } from "../src/tools/browser-tools/action-tables.js";
import { ownerYes } from "../src/tool-execution/owner-yes.test-helper.js";
import { clearSessionProfile, setSessionProfile } from "../src/autonomy/profile-store.js";
import { BACKENDS, browser, CARD, frame, labels, openPage, page, PAYPAL_BUTTONS, pressed, refOf, run, seam, session, show, startSession, STRIPE_CARD } from "./helpers/money-press.js";

afterAll(() => browser?.close());

describe.skipIf(!browser)("a press that can pay waits for the owner", () => {
  beforeAll(openPage);

  describe.each(BACKENDS)("%s", (_name, make) => {
    beforeEach(() => { startSession(make); });

    // What the button is called says nothing; a longer word list would fail each of these.
    it.each([
      ["a card field", `${CARD}<button>Zrbflx</button>`, "Zrbflx"],
      ["a card field in a same-site frame", `<iframe srcdoc='${CARD}' style="width:300px;height:60px"></iframe><button>Weiter</button>`, "Weiter"],
      ["a card field in a shadow root", `<div id="h"></div><script>h.attachShadow({mode:"open"}).innerHTML='${CARD}'</script><button>続行</button>`, "続行"],
      ["Stripe's card form", `${STRIPE_CARD}<button>Bestätigen</button>`, "Bestätigen"],
      ["Shopify's card form", `${frame("https://checkout.shopifycs.com/number?id=1")}<button>→ ok</button>`, "→ ok"],
      ["a form that goes to PayPal", `<form action="https://www.paypal.com/cgi-bin/webscr" method="post"><button>Köp</button></form>`, "Köp"],
      ["a wallet's own button", `<button class="gpay-button" aria-label="G">G</button>`, "G"],
      ["a pay button dressed as a radio", `${CARD}<div role="radio" tabindex="0">Zahlen</div>`, "Zahlen"],
      ["a pay button dressed as an expander", `${CARD}<button aria-expanded="false">Payer</button>`, "Payer"],
      ["a pay button dressed as a link", `${CARD}<a href="#">Betala</a>`, "Betala"],
    ])("%s", async (_what, body, name) => {
      await show(body);
      const no = await run({ action: "click", ref: await refOf(name) });
      expect(no.status).toBe("declined");
      expect(seam.asked[0]).toMatchObject({ asks: [{ kind: "money" }], alwaysAsk: true });
      expect(labels()).toEqual([name]);
      expect(await pressed()).toEqual([]);
      seam.answer = async () => true;
      const yes = await run({ action: "click", ref: await refOf(name) });
      expect(yes.isError, String(yes.content)).toBeFalsy();
      expect(yes.content).toContain("approved this press as a payment step");
      expect((await pressed()).filter((p) => p !== "submitted")).toHaveLength(1);
      expect(labels()).toEqual([name, name]);
    });

    it("a payment company's own frame: a click on it asks, though the page around it is an ordinary one", async () => {
      await show(`${PAYPAL_BUTTONS}<button>Add to cart</button>`);
      await run({ action: "click", selector: "iframe" });
      expect(seam.asked).toHaveLength(1);
      expect(String(seam.asked[0].context)).toContain("PayPal's own payment button");
      await run({ action: "click", ref: await refOf("Add to cart") });
      expect(seam.asked).toHaveLength(1);
      expect(await pressed()).toEqual(["Add to cart"]);
    });

    it("a payment company's own page asks under a profile that lets money through", async () => {
      setSessionProfile(session, "Autonomous");
      try {
        await show("<button>Ga door</button>", "https://checkout.stripe.com/c/pay/1");
        await run({ action: "click", ref: await refOf("Ga door") });
        expect(seam.asked).toHaveLength(1);
        expect(await pressed()).toEqual([]);
      } finally { clearSessionProfile(session); }
    });

    it("on a payment company's own page even a tick asks: it can act at once there", async () => {
      setSessionProfile(session, "Autonomous");
      try {
        await show('<label><input type="checkbox" aria-label="Automatic payouts"> Automatic payouts</label>', "https://dashboard.stripe.com/settings/payouts");
        await run({ action: "click", ref: await refOf("Automatic payouts") });
        expect(seam.asked).toHaveLength(1);
        expect(await pressed()).toEqual([]);
      } finally { clearSessionProfile(session); }
    });

    it("a yes to acting on a bank's page is one card, not two", async () => {
      seam.answer = async () => true;
      await show("<button>Ga door</button>", "https://www.chase.com/transfer");
      await run({ action: "click", ref: await refOf("Ga door") });
      expect(seam.asked).toHaveLength(1);
      expect(await pressed()).toEqual(["Ga door"]);
    });

    it("an order button is one card, and its own", async () => {
      seam.answer = async () => true;
      await show(`${CARD}<button>Place your order</button>`);
      const result = await run({ action: "click", ref: await refOf("Place your order") });
      expect(seam.asked.map((c) => c.toolName)).toEqual(["browser.place_order"]);
      expect(result.content).toContain("ORDER BUTTON PRESSED");
      expect(await pressed()).toEqual(["Place your order"]);
    });

    // Pressed by a selector that names nothing, it is known for an order button
    // only at the press.
    it("a second order found only at the press says it is a second", async () => {
      seam.answer = async () => true;
      for (const step of ["one", "two"]) {
        await show(`${CARD}<button class="k">Place your order</button>`, `https://shop.test/${step}`);
        await run({ action: "click", selector: ".k" });
      }
      expect(seam.asked.map((c) => c.asks)).toEqual([[{ kind: "money" }], [{ kind: "money" }, { kind: "repeat-order" }]]);
      expect(String(seam.asked[1].context)).toContain("SECOND order");
    });

    it("in command it still asks", async () => {
      await show(`${CARD}<button>Zrbflx</button>`);
      await run({ action: "click", ref: await refOf("Zrbflx"), _commandGrant: "agent-in-command:1" });
      expect(seam.asked).toHaveLength(1);
      expect(await pressed()).toEqual([]);
    });

    // A new action that writes to a page has to be given a line here.
    describe("every way the tool can press", () => {
      const FORM = `<form action="/buy">${CARD}<button id="go">Zrbflx</button></form>`;
      const asks: Record<string, () => Promise<Record<string, unknown>>> = {
        click: async () => ({ selector: "#go" }),
        click_text: async () => ({ text: "Zrbflx" }),
        act: async () => ({ text: "click the Zrbflx button" }),
        press: async () => { await page.focus("input"); return { key: "Enter" }; },
      };
      const presses = Object.keys(asks);
      const elsewhere: Record<string, string> = {
        fill: "types into a field", select: "chooses an option", upload: "covered below", dialog_accept: "covered below",
        evaluate: "a model's script can change nothing (browser/inspect-script.ts)", bookmark_add: "writes no page", release_download: "writes no page",
      };
      it("is listed", () => {
        expect([...presses, ...Object.keys(elsewhere)].sort()).toEqual([...PAGE_WRITE_ACTIONS].sort());
      });
      it.each(presses)("%s", async (action) => {
        await show(FORM);
        const result = await run({ action, ...await asks[action]() });
        expect(result.status).toBe("declined");
        expect(labels()).toEqual(["Zrbflx"]);
        expect(await pressed()).toEqual([]);
      });
      it("Space on the button, and Enter with nothing focused", async () => {
        await show(FORM);
        await page.focus("#go");
        await run({ action: "press", key: "Space" });
        await page.evaluate("document.activeElement.blur()");
        await run({ action: "press", key: "Enter" });
        expect(seam.asked).toHaveLength(2);
        expect(await pressed()).toEqual([]);
      });
    });

    describe("on a page that takes a card, what only the browser answers is not asked about", () => {
      it("typing, choosing, ticking and opening", async () => {
        await show(`<form>${CARD}<select aria-label="Land"><option>SE</option><option>NO</option></select><label><input type="checkbox" id="same">Same address</label>
          <textarea aria-label="Note"></textarea></form><details><summary>More</summary>text</details>`);
        for (const args of [
          { action: "fill", ref: await refOf("Kartennummer"), value: "4242" },
          { action: "select", ref: await refOf("Land"), value: "NO" },
          { action: "click", selector: "#same" },
          { action: "click", selector: "summary" },
          { action: "press", key: "Tab" },
        ]) {
          const result = await run(args);
          expect(result.isError, `${JSON.stringify(args)}: ${result.content}`).toBeFalsy();
        }
        expect(seam.asked).toEqual([]);
      });
      it("Enter and Space in a note", async () => {
        await show(`<form>${CARD}<textarea></textarea></form>`);
        await page.focus("textarea");
        await run({ action: "press", key: "Enter" });
        await run({ action: "press", key: "Space" });
        expect(seam.asked).toEqual([]);
      });
    });

    describe("ordinary pages are pressed as they always were", () => {
      const HIDDEN_STRIPE = [
        frame("https://js.stripe.com/v3/controller-1.html", "width:1px;height:1px;position:absolute"),
        frame("https://js.stripe.com/v3/m-outer-1.html", "width:300px;height:60px;visibility:hidden"),
        frame("https://js.stripe.com/v3/elements-inner-card-1.html", "width:300px;height:60px;opacity:0"),
        frame("https://js.stripe.com/v3/elements-inner-card-2.html", "width:300px;height:60px;display:none"),
        frame("https://js.stripe.com/v3/elements-inner-card-3.html", "width:300px;height:60px;position:absolute;top:-999px"),
      ].join("");
      it.each([
        ["mail", `<div contenteditable="true" aria-label="Body">Hi, pay the $400 invoice</div><button>Send</button>`, "Send"],
        ["a document", `<h1>Payment terms</h1><p>Visa ending 4242</p><button>Share</button>`, "Share"],
        ["invoicing with no card fields", `<table><tr><td>Total due</td><td>$1,240.00</td></tr></table><form><input aria-label="Amount" value="1240"><button>Save invoice</button></form>`, "Save invoice"],
        ["a CMS", `<form action="/wp-admin/post.php"><input aria-label="Title"><button>Publish</button></form>`, "Publish"],
        ["a shop's product page with Stripe loaded and nothing of it shown", `${HIDDEN_STRIPE}<button>Add to cart</button>`, "Add to cart"],
        ["a product page with a pay-later line and a PayPal button", `${frame("https://js.stripe.com/v3/elements-inner-payment-method-messaging-1.html")}${frame("https://www.paypal.com/credit-presentment/smart/message?a=1")}${PAYPAL_BUTTONS}<button>Size M</button>`, "Size M"],
        ["a hidden card field", `<input autocomplete="cc-number" style="display:none"><button>Next</button>`, "Next"],
        ["a sign-in page", `<form action="/login"><input autocomplete="username"><input type="password" autocomplete="current-password"><button>Sign in</button></form>`, "Sign in"],
        ["a cart with a total", `<p>Total: $98.10</p><button>Update quantity</button>`, "Update quantity"],
        ["a page that links to Stripe", `<a href="https://stripe.com">Powered by Stripe</a><button>Next</button>`, "Next"],
        ["an email field marked cc", `<input autocomplete="off" name="cc" aria-label="Cc"><button>Done</button>`, "Done"],
      ])("%s", async (_what, body, name) => {
        await show(body);
        const result = await run({ action: "click", ref: await refOf(name) });
        expect(result.isError, String(result.content)).toBeFalsy();
        expect(result.content).not.toContain("payment step");
        await run({ action: "press", key: "Enter" });
        expect(seam.asked).toEqual([]);
        expect(await pressed()).toContain(name);
      });
      it("a payment company's manual, until it takes a card itself", async () => {
        await show("<button>Copy</button>", "https://docs.stripe.com/payments/quickstart");
        await run({ action: "click", ref: await refOf("Copy") });
        await run({ action: "press", key: "Enter" });
        expect(seam.asked).toEqual([]);
        await show(`${CARD}<button>Copy</button>`, "https://docs.stripe.com/testing");
        await run({ action: "click", ref: await refOf("Copy") });
        expect(seam.asked).toHaveLength(1);
      });
      it("the owner's own app under development, until it shows a card form", async () => {
        await show(`<button>Zrbflx</button>`, "http://localhost:5173/checkout");
        await run({ action: "click", ref: await refOf("Zrbflx") });
        expect(seam.asked).toEqual([]);
        expect(await pressed()).toEqual(["Zrbflx"]);
        await show(`${CARD}<button>Zrbflx</button>`, "http://localhost:5173/checkout");
        await run({ action: "click", ref: await refOf("Zrbflx") });
        expect(labels()).toEqual(["Zrbflx"]);
        expect(await pressed()).toEqual([]);
      });
    });

    describe("a page that won't say, or changes", () => {
      it("unreadable asks, whatever the page was, and the yes presses it once", async () => {
        await show(`<button id="go">Next</button>`, "https://shop.test/other");
        seam.readable = false;
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(1);
        expect(String(seam.asked[0].context)).toContain("could not be read");
        expect(await pressed()).toEqual([]);
        seam.answer = async () => true;
        await run({ action: "click", selector: "#go" });
        expect(await pressed()).toEqual(["go"]);
      });
      it("unreadable on the owner's own app under development does too", async () => {
        await show(`<button id="go">Next</button>`, "http://localhost:5173/");
        seam.readable = false;
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(1);
        expect(String(seam.asked[0].context)).toContain("could not be read");
        expect(await pressed()).toEqual([]);
      });
      it("a page that took a card keeps asking when it stops showing the field, and another site does not", async () => {
        await show(`${CARD}<input type="checkbox" id="c"><button id="go">Zrbflx</button>`);
        await run({ action: "click", selector: "#c" });
        await page.evaluate("document.querySelector('[autocomplete]').remove()");
        await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Zrbflx"]);
        await show(`<button id="go">Zrbflx</button>`, "https://blog.test/thanks");
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(1);
      });
      it("a button swapped while the card was open is a new question, and only what was said yes to is pressed", async () => {
        await show(`${CARD}<button id="go">Save</button>`);
        const answers = [true, false];
        seam.answer = async () => { await page.evaluate("document.querySelector('#go').textContent = 'Pay 900'"); return answers.shift()!; };
        const result = await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Save", "Pay 900"]);
        expect(result.status).toBe("declined");
        expect(await pressed()).toEqual([]);
      });
      it("a page that swaps it every time is given up on, with nothing pressed", async () => {
        await show(`${CARD}<button id="go">0</button>`);
        seam.answer = async () => { await page.evaluate("document.querySelector('#go').textContent += '1'"); return true; };
        const result = await run({ action: "click", selector: "#go" });
        expect(result.metadata).toMatchObject({ browserStatus: "page-changed" });
        expect(await pressed()).toEqual([]);
      });
    });

    // Electron main keeps running through an update of the server alone, and
    // drops a message it does not know: the press can't be looked at, which is
    // the app's doing and not the page's.
    describe.runIf(_name === "in-app view")("with a desktop app older than the server", () => {
      const desktop = vi.fn(() => true);
      const before = { bridge: process.env.LAX_DESKTOP_BRIDGE, send: process.send?.bind(process) };
      beforeEach(() => { seam.oldApp = true; desktop.mockClear(); process.env.LAX_DESKTOP_BRIDGE = "1"; process.send = desktop as never; });
      afterEach(() => {
        if (before.bridge === undefined) delete process.env.LAX_DESKTOP_BRIDGE; else process.env.LAX_DESKTOP_BRIDGE = before.bridge;
        process.send = before.send;
      });

      it("every press asks at once, names the control, and says the app needs updating, not that the page is unsafe", async () => {
        await show(`<button id="go">Next</button>`, "https://shop.test/other");
        const started = Date.now();
        await run({ action: "click", ref: await refOf("Next") });
        expect(Date.now() - started).toBeLessThan(4_000);
        expect(desktop).not.toHaveBeenCalled();
        expect(seam.asked[0]).toMatchObject({ asks: [{ kind: "app-outdated" }], alwaysAsk: true });
        const card = cardWords({ asks: seam.asked[0].asks as [], context: String(seam.asked[0].context) }).context;
        expect(card).toMatch(/^The LAX app on this computer needs updating before it can check what this press does\. Press "Next" on shop\.test\./);
        expect(card).toContain("quit LAX and open it again, or install its latest version");
        expect(card).not.toMatch(/could not be read|can pay|move money/);
        expect(await pressed()).toEqual([]);
      });

      it("the yes presses it once, in command it still asks, and a page known to take a card says that too", async () => {
        await show(`<button id="go">Next</button>`, "https://shop.test/other");
        await run({ action: "click", selector: "#go", _commandGrant: "agent-in-command:1" });
        expect(seam.asked).toHaveLength(1);
        expect(await pressed()).toEqual([]);
        seam.answer = async () => true;
        await run({ action: "click", selector: "#go" });
        expect(await pressed()).toEqual(["go"]);
        seam.oldApp = false;
        await show(`${CARD}<input type="checkbox" id="c"><button id="go">Zrbflx</button>`);
        await run({ action: "click", selector: "#c" });
        seam.oldApp = true;
        await run({ action: "click", selector: "#go" });
        expect(seam.asked.at(-1)).toMatchObject({ asks: [{ kind: "app-outdated" }, { kind: "money" }] });
        expect(String(seam.asked.at(-1)!.context)).toContain("This page also looks like a payment step");
      });
    });

    describe("in a run with nobody to ask", () => {
      const job = { action: "click", selector: "#go", _callContext: "cron", _toolCallId: "tc-1" };
      it("it waits in the inbox, and the owner's yes presses that button once", async () => {
        await show(`${CARD}<button id="go">Zrbflx</button>`);
        const parked = await run(job);
        expect(parked.metadata).toMatchObject({ needsUserAsk: [{ kind: "money" }], needsUser: expect.stringContaining('Press "Zrbflx" on shop.test') });
        expect(await pressed()).toEqual([]);
        await run({ ...job, _userGrant: ownerYes(["money"]) });
        expect(await pressed()).toEqual(["go"]);
        expect(seam.asked).toEqual([]);
      });
      it("the yes to one button is not one to an order button there by now", async () => {
        await show(`${CARD}<button id="go">Save</button>`);
        await run({ ...job });
        await page.evaluate("document.querySelector('#go').id = 'x'; document.body.insertAdjacentHTML('beforeend', '<button id=go>Buy now</button>')");
        expect((await run({ ...job, _userGrant: ownerYes(["money"]) })).metadata?.needsUser).toBeTruthy();
        expect(await pressed()).toEqual([]);
      });
      it("a yes to something else, or to a button that has since changed, presses nothing", async () => {
        await show(`${CARD}<button id="go">Zrbflx</button>`);
        expect((await run({ ...job, _userGrant: ownerYes(["human-check"]) })).metadata?.needsUser).toBeTruthy();
        await page.evaluate("document.querySelector('#go').textContent = 'Pay 900'");
        expect(String((await run({ ...job, _userGrant: ownerYes(["money"]) })).metadata?.needsUser)).toContain("Pay 900");
        expect(await pressed()).toEqual([]);
      });
    });
  });
});

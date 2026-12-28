// Which pages and presses the browser tool's money check sees through: pages that
// hide, delay or misname their card form, and the ordinary buttons that stand
// near a payment company's frames. Real pages in a real headless Chromium,
// through both backends (helpers/money-press.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/money-press-seam.js")).isolatedRead(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { clearSessionProfile, setSessionProfile } from "../src/autonomy/profile-store.js";
import { AFTER_CARD_MS } from "../src/browser/payment-memory.js";
import { withPressGuard } from "../src/browser/press-guard.js";
import type { BrowserBackend } from "../src/browser/backend.js";
import { pendingDialogs } from "../src/browser/dialog-handler.js";
import { BACKENDS, browser, CARD, frame, frames, labels, openPage, page, pressed, refOf, run, seam, serve, session, show, startSession, STRIPE_CARD } from "./helpers/money-press.js";

afterAll(() => browser?.close());

/** Press the control of this name and say how many cards it took. */
async function cardsFor(name: string): Promise<number> {
  const before = seam.asked.length;
  await run({ action: "click", ref: await refOf(name) });
  return seam.asked.length - before;
}
const addsStripe = "document.body.insertAdjacentHTML('beforeend', '<div><iframe src=https://js.stripe.com/v3/elements-inner-card-1.html style=width:300px;height:60px></iframe></div>')";

describe.skipIf(!browser)("what the money check sees of a page", () => {
  beforeAll(openPage);
  describe.each(BACKENDS)("%s", (name, make) => {
    beforeEach(() => { startSession(make); });
    const external = name === "external Chrome";

    describe("a page can't talk the check out of what it shows", () => {
      it.each([
        ["one that breaks closest", "Element.prototype.closest = () => { throw 1 }"],
        ["one that hides its card field from a query", "const q = Document.prototype.querySelectorAll; Document.prototype.querySelectorAll = function (s) { return q.call(this, 'button') }; Element.prototype.querySelectorAll = () => []"],
        ["one that says every element is invisible", "Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 })"],
      ])("%s", async (_what, breaks) => {
        for (const card of [CARD, STRIPE_CARD]) {
          await show(`${card}<button id="go">Weiter</button>`);
          await page.evaluate(`(() => { ${breaks} })()`);
          await run({ action: "click", selector: "#go" });
          expect(labels()).toEqual(["Weiter"]);
          expect(await pressed()).toEqual([]);
          seam.asked.length = 0;
        }
      });
    });

    describe("the page is judged as it is when the press is made", () => {
      it("a form that arrives as the mouse does", async () => {
        await show(`<button id="go">Weiter</button><script>addEventListener("mousemove", () => { ${addsStripe} }, { once: true })</script>`);
        await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Weiter"]);
        expect(await pressed()).toEqual([]);
      });
      // Only external Chrome waits for a control that can't be pressed yet.
      it.runIf(external).each([
        ["greyed out", `<button id="go" disabled>Weiter</button>`, "document.querySelector('#go').disabled = false"],
        ["under a spinner", `<button id="go">Weiter</button><div id="spin" style="position:fixed;inset:0"></div>`, "document.querySelector('#spin').remove()"],
      ])("a button that was %s, and a form that came with it", async (_what, body, ready) => {
        await show(body);
        await page.evaluate(`setTimeout(() => { ${addsStripe}; ${ready} }, 700)`);
        await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Weiter"]);
        expect(await pressed()).toEqual([]);
        seam.answer = async () => true;
        await run({ action: "click", selector: "#go" });
        expect(await pressed()).toEqual(["go"]);
      });
      it("a form whose frame is still on its way", async () => {
        frames.set("https://js.stripe.com/v3/elements-inner-card-slow.html", "slow");
        await show(`<button id="go">Weiter</button>`);
        await page.evaluate(`(() => { ${addsStripe.replace("card-1", "card-slow")} })()`);
        await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Weiter"]);
        expect(await pressed()).toEqual([]);
      });
      it("a press is made once, though the page is busy or gone right after it", async () => {
        await show(`<button id="go">Next</button><script>window.n = 0; go.addEventListener("click", () => { n++; const until = Date.now() + 1500; while (Date.now() < until); })</script>`);
        await run({ action: "click", ref: await refOf("Next") });
        expect(await page.evaluate("n")).toBe(1);
      });
    });

    describe("card fields that only their names give away", () => {
      it.each([
        ["as shops name them", `<input name="cardnumber" placeholder="1234 1234 1234 1234"><input name="exp-date"><input name="cvc">`],
        ["in camel case", `<input id="ccNumber"><input id="ccExpiry">`],
        ["by placeholder", `<input placeholder="1234 5678 9012 3456"><input placeholder="MM / YY">`],
        ["by label, in German", `<label>Kartennummer <input></label><label>Gültig bis <input></label>`],
        ["by label, in French", `<label>Numéro de carte <input></label><label>Cryptogramme <input></label>`],
        ["in Japanese", `<input aria-label="カード番号"><input aria-label="有効期限">`],
        ["with the month in a list", `<input name="card_no"><select name="exp_month"><option>1</option></select>`],
        ["a saved card's code alone", `<input name="cvv">`],
        ["one field to a frame", `<iframe srcdoc='<input name="cardnumber">' style="width:200px;height:50px"></iframe><iframe srcdoc='<input name="expiry">' style="width:200px;height:50px"></iframe>`],
      ])("%s", async (_what, body) => {
        await show(`${body}<button>Weiter</button>`);
        expect(await cardsFor("Weiter")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      it.each([
        ["an email", `<input name="to"><input name="cc"><input name="bcc">`],
        ["a library card", `<input name="card_number" aria-label="Library card number"><input type="password" name="pin">`],
        ["a sign-in code", `<input name="email"><input name="code" aria-label="Security code">`],
        ["a passport", `<input name="passport_no"><input name="expiry_date">`],
      ])("and not %s", async (_what, body) => {
        await show(`${body}<button>Weiter</button>`);
        expect(await cardsFor("Weiter")).toBe(0);
        expect(await pressed()).toEqual(["Weiter"]);
      });
    });

    describe("links", () => {
      it("one on a page that takes a card asks: a script can pay on its click", async () => {
        await show(`${CARD}<a id="pay" href="/order/submit">Bezahlen</a><script>pay.addEventListener("click", (e) => { e.preventDefault(); })</script>`);
        expect(await cardsFor("Bezahlen")).toBe(1);
        await page.focus("#pay");
        await run({ action: "press", key: "Enter" });
        expect(seam.asked).toHaveLength(2);
        expect(await pressed()).toEqual([]);
      });
      it("one on a page that takes none is followed", async () => {
        await show(`<a href="/order/2">Read more</a>`);
        expect(await cardsFor("Read more")).toBe(0);
        expect(page.url()).toBe("https://shop.test/order/2");
      });
      it.each(["https://stripe.com/pricing", "https://squareup.com/us/en/the-bottom-line/selling", "https://plaid.com/blog/a", "https://www.adyen.com/pricing"])("%s: a link is followed and a button asks", async (url) => {
        await show(`<button>Weiter</button><a href="https://example.test/2">Read more</a>`, url);
        expect(await cardsFor("Weiter")).toBe(1);
        expect(await cardsFor("Read more")).toBe(0);
        expect(page.url()).toBe("https://example.test/2");
      });
      it.each(["https://dashboard.stripe.com/payments", "https://squareup.com/dashboard/items", "https://www.mollie.com/checkout/select"])("%s: a link asks", async (url) => {
        setSessionProfile(session, "Autonomous");
        try {
          await show(`<a href="/2">Read more</a>`, url);
          expect(await cardsFor("Read more")).toBe(1);
          expect(await pressed()).toEqual([]);
        } finally { clearSessionProfile(session); }
      });
    });

    it("an old page with no doctype is read like any other", async () => {
      serve(`${CARD}<div id="go" role="button">Weiter</div><a href="/2">More</a>`, "");
      await page.goto("https://shop.test/old");
      await run({ action: "click", selector: "#go" });
      expect(labels()).toEqual(["Weiter"]);
    });

    it("a link over two lines is pressed on its text", async () => {
      await show(`<p style="width:120px;font:16px monospace">aaaaaaaa <a href="/2" id="go">bb cccccccccccc</a></p>`);
      await run({ action: "click", ref: await refOf("cccc") });
      expect(page.url()).toBe("https://shop.test/2");
    });

    it("a card form after sixty other frames is still seen", async () => {
      await show(`${Array.from({ length: 65 }, (_, i) => frame(`https://ads.test/${i}`, "width:20px;height:20px")).join("")}${STRIPE_CARD}<button>Weiter</button>`);
      expect(await cardsFor("Weiter")).toBe(1);
    });

    describe("the pages after the one that took a card", () => {
      const cardThenYes = async () => {
        seam.answer = async () => true;
        await show(`${CARD}<button>Weiter</button>`, "https://shop.test/checkout/pay");
        expect(await cardsFor("Weiter")).toBe(1);
        seam.answer = async () => false;
      };
      const REVIEW = `<button>Bestellung abschicken</button><a href="/terms">AGB</a>`;
      it("ask on the same site, for a button and not a link", async () => {
        await cardThenYes();
        await show(REVIEW, "https://www.shop.test/checkout/review");
        expect(await cardsFor("Bestellung abschicken")).toBe(1);
        expect(String(seam.asked[1].context)).toContain("took card details on shop.test just before");
        expect(await pressed()).toEqual([]);
        expect(await cardsFor("AGB")).toBe(0);
      });
      it("also when the bank was asked in between, and not once the tab was on another site", async () => {
        setSessionProfile(session, "Autonomous");
        try {
          await cardThenYes();
          await show("<button>OK</button>", "https://hooks.stripe.com/3ds");
          await cardsFor("OK");
          await show(REVIEW, "https://shop.test/checkout/review");
          expect(await cardsFor("Bestellung abschicken")).toBe(1);
          await show("<button>Weiter</button>", "https://blog.test/");
          expect(await cardsFor("Weiter")).toBe(0);
          await show(REVIEW, "https://shop.test/checkout/review");
          expect(await cardsFor("Bestellung abschicken")).toBe(0);
        } finally { clearSessionProfile(session); }
      });
      it("and not for ever", async () => {
        await cardThenYes();
        await show(REVIEW, "https://shop.test/checkout/review");
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now + AFTER_CARD_MS + 1);
        try { expect(await cardsFor("Bestellung abschicken")).toBe(0); } finally { clock.mockRestore(); }
      });
    });

    describe("a frame of another site the press lands in", () => {
      const press = async (inside: string) => {
        frames.set("https://widget.test/f", inside);
        await show(frame("https://widget.test/f", "margin:180px;width:300px;height:200px"));
        await run({ action: "click", selector: "iframe" });
      };
      it("with a card form in it", async () => {
        await press(`${CARD}<button style="position:fixed;left:40%;top:40%;width:20%;height:20%">Weiter</button>`);
        expect(seam.asked).toHaveLength(1);
        if (external) expect(labels()).toEqual(["Weiter"]);
      });
      // The in-app view can't look inside one.
      it("with nothing of the kind: external Chrome sees so, the in-app view asks", async () => {
        await press(`<button style="position:fixed;left:40%;top:40%;width:20%;height:20%">Play</button>`);
        expect(seam.asked).toHaveLength(external ? 0 : 1);
        if (!external) expect(String(seam.asked[0].context)).toContain("a frame from widget.test that could not be read");
      });
    });

    describe("a card form behind a closed shadow root", () => {
      const sealed = (tag: string, inside: string) => `<${tag} id="h" style="display:block;width:300px;height:60px"></${tag}><button>Weiter</button><script>h.attachShadow({ mode: "closed" }).innerHTML = ${JSON.stringify(inside)}</script>`;
      it("is seen by its element's name", async () => {
        await show(sealed("x-card-form", CARD));
        expect(await cardsFor("Weiter")).toBe(1);
      });
      it.runIf(external)("and under any name, a frame in it too", async () => {
        for (const inside of [CARD, STRIPE_CARD]) {
          await show(sealed("div", inside));
          expect(await cardsFor("Weiter")).toBe(1);
        }
      });
      it.runIf(external)("and one that only sounds like it is not", async () => {
        await show(sealed("x-payment-method", "<p>We take Visa</p>"));
        expect(await cardsFor("Weiter")).toBe(0);
      });
    });

    describe("\"Add to cart\" beside a payment company's messages and buttons", () => {
      it.each([
        ["Stripe's pay-later line", frame("https://js.stripe.com/v3/elements-inner-payment-method-messaging-1.html")],
        ["Stripe Link", frame("https://js.stripe.com/v3/elements-inner-link-authentication-1.html") + frame("https://js.stripe.com/v3/link-login-inner-1.html")],
        ["Google Pay's button", frame("https://pay.google.com/gp/p/generate_gpay_btn_img")],
        ["PayPal's row of cards", frame("https://www.paypal.com/smart/buttons?components=marks") + frame("https://www.paypal.com/smart/installments?x=1")],
        ["Klarna's line", `<klarna-placement>${frame("https://js.klarna.com/x")}</klarna-placement>`],
        ["Affirm's line", `<p class="affirm-as-low-as">${frame("https://cdn1.affirm.com/x")}</p>`],
        ["Afterpay's line", `<square-placement>${frame("https://static.afterpay.com/x")}</square-placement>`],
      ])("%s", async (_what, body) => {
        await show(`${body}<button>Add to cart</button>`);
        expect(await cardsFor("Add to cart")).toBe(0);
        expect(await pressed()).toEqual(["Add to cart"]);
        await run({ action: "click", selector: "iframe" });
        expect(seam.asked).toHaveLength(1);
      });
      it.each([
        ["PayPal's card fields", frame("https://www.paypal.com/smart/card-fields?x=1")],
        ["Stripe's payment form", frame("https://js.stripe.com/v3/elements-inner-payment-1.html")],
        ["Square's card form", frame("https://web.squarecdn.com/1.72.0/single-card-element-iframe.html")],
        ["Klarna's frame on its own", frame("https://js.klarna.com/x")],
        ["another company's form in Klarna's message", `<klarna-placement>${STRIPE_CARD}</klarna-placement>`],
      ])("but %s asks", async (_what, body) => {
        await show(`${body}<button>Weiter</button>`);
        expect(await cardsFor("Weiter")).toBe(1);
      });
    });

    describe("beside a card form on a one-page checkout", () => {
      const COUPON = (label: string, more = "") => `<form action="/pay">${CARD}<button>Weiter</button></form><form action="/coupon"><input name="code">${more}<button>${label}</button></form>`;
      it("the button of a promo code's own form is pressed", async () => {
        await show(COUPON("Apply coupon"));
        expect(await cardsFor("Apply coupon")).toBe(0);
        expect(await pressed()).toEqual(["Apply coupon", "submitted"]);
      });
      it.each([
        ["one that says it pays", COUPON("Pay with code"), "Pay with code"],
        ["one with a card in its form", COUPON("Apply coupon", `<input name="cvc">`), "Apply coupon"],
        ["one in the card's own form", `<form>${CARD}<input name="code"><button>Apply coupon</button></form>`, "Apply coupon"],
        ["one that is no form's button", `${CARD}<input name="code"><button type="button">Apply coupon</button>`, "Apply coupon"],
        ["one whose facts say nothing", `${CARD}<button type="button">Close</button>`, "Close"],
      ])("%s asks", async (_what, body, button) => {
        await show(body);
        expect(await cardsFor(button)).toBe(1);
        expect(await pressed()).toEqual([]);
      });
    });

    it("a press said yes to is made once in a call, whatever tries it again", async () => {
      await show(`${CARD}<button id="go">Weiter</button>`);
      const backend = seam.manager as BrowserBackend;
      const twice = withPressGuard({ sessionId: session, pageUrl: () => page.url(), cleared: () => true }, async () => {
        await backend.click("#go");
        await backend.click("#go");
      });
      await expect(twice).rejects.toThrow('"Weiter" was already tried once');
      expect(await pressed()).toEqual(["go"]);
    });
  });

  // External Chrome only: the in-app view hands its dialogs to the person.
  describe("a page's own confirm box, answered through the tool", () => {
    beforeEach(() => { startSession(BACKENDS[0][1]); seam.settles = true; });
    const ASKS = `<button id="go">Weiter</button><script>go.onclick = () => { window.said = confirm("Charge 900?") }</script>`;
    const said = () => page.evaluate("window.said");

    it("a press that opens one comes back with it, and the page is left as it was", async () => {
      await show(ASKS);
      const result = await run({ action: "click", ref: await refOf("Weiter") });
      expect(result.isError, String(result.content)).toBeFalsy();
      expect(result.content).toContain("Charge 900?");
      expect(pendingDialogs(page)).toHaveLength(1);
      const stuck = new Promise((resolve) => { setTimeout(() => resolve("stuck"), 1_500); });
      expect(await Promise.race([(seam.manager as BrowserBackend).fingerprint(), stuck])).toBe("");
      expect(seam.asked).toEqual([]);
      expect((await run({ action: "dialog_dismiss" })).content).toContain("Dismissed confirm dialog");
      expect(await said()).toBe(false);
    });
    it("OK on an ordinary page is said without asking", async () => {
      await show(ASKS);
      await run({ action: "click", selector: "#go" });
      expect((await run({ action: "dialog_accept" })).content).toContain("Accepted confirm dialog");
      expect(await said()).toBe(true);
      expect(seam.asked).toEqual([]);
    });
    it("OK on a page that takes a card waits for the owner, and their yes says it", async () => {
      await show(`${CARD}${ASKS}`);
      seam.answer = async () => true;
      await run({ action: "click", selector: "#go" });
      seam.answer = async () => false;
      expect((await run({ action: "dialog_accept" })).status).toBe("declined");
      expect(labels()).toEqual(["Weiter", 'OK to "Charge 900?"']);
      expect(pendingDialogs(page)).toHaveLength(1);
      seam.answer = async () => true;
      expect((await run({ action: "dialog_accept" })).content).toContain("Accepted confirm dialog");
      expect(await said()).toBe(true);
    });
    it("one on a page nobody has looked at yet asks", async () => {
      serve(ASKS);
      await page.goto("https://shop.test/new");
      await page.evaluate("setTimeout(() => go.onclick())");
      await vi.waitFor(() => { expect(pendingDialogs(page)).toHaveLength(1); });
      expect((await run({ action: "dialog_accept" })).status).toBe("declined");
      await run({ action: "dialog_dismiss" });
      expect(await said()).toBe(false);
    });
  });
});

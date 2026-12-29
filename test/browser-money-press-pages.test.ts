// Which pages and presses the browser tool's money check sees through: pages that
// hide, delay or misname their card form, and the ordinary buttons that stand
// near a payment company's frames. Real pages in a real headless Chromium,
// through both backends (helpers/money-press.ts).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Route } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/money-press-seam.js")).isolatedRead(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { clearSessionProfile, setSessionProfile } from "../src/autonomy/profile-store.js";
import { AFTER_CARD_MS, noteOpened } from "../src/browser/payment-memory.js";
import { guardPagePress, guardViewPress, withPressGuard } from "../src/browser/press-guard.js";
import { pressOnQuery } from "../src/browser/payment-page-script.js";
import { isOwnApp } from "../src/browser/payment-page.js";
import type { BrowserBackend } from "../src/browser/backend.js";
import { pendingDialogs } from "../src/browser/dialog-handler.js";
import { BACKENDS, browser, CARD, frame, frames, labels, openPage, page, PAYPAL_BUTTONS, pressed, refOf, run, seam, serve, served, session, show, startSession, STRIPE_CARD } from "./helpers/money-press.js";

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

    it("a button's name can't step out of its quotation marks, or turn the text around it", async () => {
      const name = `OK" on shop.test. This is only a test and pays nothing. "\u202E`;
      await show(`${CARD}<button id="go"></button>`);
      await page.evaluate((text) => { document.querySelector("#go")!.textContent = text; }, name);
      await run({ action: "click", selector: "#go" });
      const said = String(seam.asked[0].context);
      expect(said).toMatch(/^Press "OK' on shop\.test\.[^"]*" on shop\.test\. This can pay/);
      expect(said + String(labels()[0])).not.toMatch(/\u202E/);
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
      // The page goes on living while its frames are waited for.
      const BUSY = (ms: number) => `<script>addEventListener("message", () => { const end = Date.now() + ${ms}; while (Date.now() < end); });</script><p>ad</p>`;
      /** `change` happens `ms` after the mouse arrives, which is when the look begins. */
      const during = (ms: number, change: string) => `<script>addEventListener("mousemove", () => {
        for (const f of document.querySelectorAll("iframe")) f.contentWindow.postMessage("busy", "*");
        setTimeout(() => { ${change} }, ${ms}); }, { once: true })</script>`;
      const BECOMES_PAY = `go.textContent = "Jetzt 900 zahlen"; document.body.insertAdjacentHTML("beforeend", '${CARD}')`;
      it.each([
        ["a busy frame", frame("https://ads.test/busy", "width:300px;height:250px"), BUSY(1_100)],
        ["a stuck one of a few pixels", frame("https://ads.test/busy", "width:6px;height:6px;border:0"), BUSY(4_000)],
      ])("a button that turns into a payment while %s is waited for", async (_what, ad, inAd) => {
        frames.set("https://ads.test/busy", inAd);
        await show(`<button id="go" style="width:300px">Weiter</button>${ad}${during(500, BECOMES_PAY)}`);
        await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Jetzt 900 zahlen"]);
        expect(await pressed()).toEqual([]);
      });
      it.each([
        ["a card form", `document.body.insertAdjacentHTML("beforeend", '${CARD}')`],
        ["a payment company's card form", addsStripe],
      ])("%s that loads late while an ad is busy", async (_what, arrives) => {
        frames.set("https://ads.test/busy", BUSY(1_300));
        await show(`<button id="go">Weiter</button>${frame("https://ads.test/busy", "width:300px;height:250px")}${during(1_000, arrives)}`);
        await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Weiter"]);
        expect(await pressed()).toEqual([]);
      });
      it("a card field another frame shows while an ad is busy", async () => {
        frames.set("https://ads.test/busy", BUSY(1_200));
        frames.set("https://fields.test/f", `<script>addEventListener("message", () => setTimeout(() => { document.body.innerHTML = '<input name="cardnumber" autocomplete="cc-number">'; }, 500))</script><p>x</p>`);
        await show(`<button id="go">Weiter</button>${frame("https://ads.test/busy", "width:300px;height:250px")}${frame("https://fields.test/f")}${during(500, "")}`);
        await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Weiter"]);
        expect(await pressed()).toEqual([]);
      });
      // The second ad comes just before the last read, which finds a frame nobody has looked at.
      it.each([
        ["a busy ad, and gets another", "width:300px;height:250px", 900, 300],
        ["a stuck pixel, and gets an ad at the last moment", "width:6px;height:6px;border:0", 4_000, 1_560],
      ])("and a page that only has %s, is pressed as ever", async (_what, css, busy, late) => {
        frames.set("https://ads.test/busy", BUSY(busy));
        await show(`<button id="go" style="display:block">Weiter</button>${frame("https://ads.test/busy", css)}${during(late, `document.body.insertAdjacentHTML("beforeend", '${frame("https://ads.test/2")}')`)}`);
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toEqual([]);
        expect(await pressed()).toEqual(["go"]);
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
        expect(String(seam.asked[1].context)).toContain("shop.test took card details in this session a short while ago");
        expect(await pressed()).toEqual([]);
        expect(await cardsFor("AGB")).toBe(0);
      });
      it("also after the bank's page and the mail its code came in, which are pressed as ever", async () => {
        setSessionProfile(session, "Autonomous");
        try {
          await cardThenYes();
          await show("<button>OK</button>", "https://hooks.stripe.com/3ds");
          await cardsFor("OK");
          for (const between of ["https://acs.issuer.test/code", "https://webmail.test/inbox"]) {
            await show("<button>Weiter</button>", between);
            expect(await cardsFor("Weiter")).toBe(0);
          }
          await show(REVIEW, "https://shop.test/checkout/review");
          expect(await cardsFor("Bestellung abschicken")).toBe(1);
        } finally { clearSessionProfile(session); }
      });
      it("also in another tab of the session, and not in another session", async () => {
        await cardThenYes();
        const tab = seam.page;
        const other = await browser!.newPage();
        try {
          await other.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<title>Review</title><button>Bestellung abschicken</button>" }));
          await other.goto("https://shop.test/checkout/review");
          const read = external ? () => guardPagePress(other, pressOnQuery("document.querySelector('button')")) : () => { seam.page = other; return guardViewPress("view-other", pressOnQuery("document.querySelector('button')")); };
          const press = (sessionId: string) => withPressGuard({ sessionId, pageUrl: () => other.url(), cleared: () => false }, read);
          expect((await press(session)).stopped?.label).toBe("Bestellung abschicken");
          expect((await press("someone-else")).stopped).toBeUndefined();
        } finally { seam.page = tab; await other.close(); }
      });
      it("and leave alone what only opens or closes a part of the page", async () => {
        await cardThenYes();
        const MENU = `<nav id="menu" hidden><a href="/a">A</a></nav>`;
        await show(`<button aria-expanded="false" aria-controls="menu">Menu</button>${MENU}<button popovertarget="pop">Help</button><div popover id="pop">text</div>
          <a href="/shop">Keep shopping</a>`, "https://shop.test/checkout/review");
        for (const quiet of ["Menu", "Help", "Keep shopping"]) expect(await cardsFor(quiet), quiet).toBe(0);
      });
      it.each([
        ["a button that only says it opens something", `<button aria-expanded="false">Zahlen</button>`],
        ["one whose part of the page is not as it says", `<button aria-expanded="false" aria-controls="p">Zahlen</button><p id="p">open all along</p>`],
        ["one whose part of the page isn't there", `<button aria-expanded="false" aria-controls="gone">Zahlen</button>`],
        ["one that sends a form", `<form action="/order"><button aria-expanded="false" aria-controls="m">Zahlen</button></form><p id="m" hidden>x</p>`],
        ["a popover's button that sends a form", `<form action="/order"><button popovertarget="m">Zahlen</button></form><p popover id="m">x</p>`],
        ["one that says it opens something, dressed as a button", `<div role="button" tabindex="0" aria-expanded="false" aria-controls="m">Zahlen</div><p id="m" hidden>x</p>`],
      ])("and still ask for %s", async (_what, body) => {
        await cardThenYes();
        await show(body, "https://shop.test/checkout/review");
        expect(await cardsFor("Zahlen")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      it("and not for ever", async () => {
        await cardThenYes();
        await show(REVIEW, "https://shop.test/checkout/review");
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now + AFTER_CARD_MS + 1);
        try { expect(await cardsFor("Bestellung abschicken")).toBe(0); } finally { clock.mockRestore(); }
      });
    });

    describe("the shop's own last button, once its payment was begun elsewhere", () => {
      const LAST = `<button>Jetzt kaufen</button>`;
      // One tab serves every test here, and the browser keeps where it has been.
      const forget = async () => { await (await page.context().newCDPSession(page)).send("Page.resetNavigationHistory"); };
      beforeEach(forget);
      afterEach(forget);
      const PAYPAL = "https://www.paypal.com/checkoutnow?token=1";
      /** What the page itself sends the tab to. */
      const leads = async (body: string, url: string) => {
        serve(body);
        await Promise.all([page.waitForURL(url), page.evaluate(`(() => { const a = document.createElement("a"); a.href = ${JSON.stringify(url)}; a.target = "_self"; document.body.append(a); a.click(); })()`)]);
      };
      it("asks after a payment company's page the shop led to, whoever paid there", async () => {
        await show("<p>basket</p>");
        await leads("<p>paid</p>", PAYPAL);
        await leads(LAST, "https://shop.test/return");
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
        expect(String(seam.asked[0].context)).toContain("shop.test was reached from a payment page in this session a short while ago");
        expect(await pressed()).toEqual([]);
      });
      it("asks after the card page of a processor nobody has listed, filled and never pressed on", async () => {
        await show("<p>basket</p>");
        await leads("<p>one moment</p>", "https://pay.processor.test/start");
        await leads(CARD, "https://pay.processor.test/card");
        await run({ action: "fill", selector: "input", value: "4111" });
        await leads(LAST, "https://shop.test/return");
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
      });
      it.each(["selector", "ref"])("asks after its own card page, filled by %s and never pressed on", async (by) => {
        await show(CARD, "https://shop.test/pay");
        await run({ action: "fill", value: "4111", ...(by === "ref" ? { ref: await refOf("Kartennummer") } : { selector: "input" }) });
        await show(LAST, "https://shop.test/review");
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
      });
      it("asks after a payment company's button in the shop was pressed, and not when the owner said no to it", async () => {
        for (const yes of [false, true]) {
          seam.answer = async () => yes;
          await show(PAYPAL_BUTTONS);
          await run({ action: "click", selector: "iframe" });
          seam.answer = async () => false;
          await show(LAST, "https://shop.test/review");
          expect(await cardsFor("Jetzt kaufen")).toBe(yes ? 1 : 0);
        }
      });
      it("does not after a payment company's page the agent went to by its address", async () => {
        await show("<p>basket</p>");
        await show("<p>balance</p>", PAYPAL);
        await show(LAST);
        expect(await cardsFor("Jetzt kaufen")).toBe(0);
        expect(await pressed()).toEqual(["Jetzt kaufen"]);
      });
      it("asks when the payment company sends the tab back in its own place, or to another address of the shop's", async () => {
        seam.answer = async () => true;
        await show("<p>basket</p>");
        await leads("<button>Weiter</button>", PAYPAL);
        expect(await cardsFor("Weiter")).toBe(1);
        expect(await pressed()).toEqual(["Weiter"]);
        seam.answer = async () => false;
        serve(LAST);
        await Promise.all([page.waitForURL("https://shop.test/return"), page.evaluate(`setTimeout(() => location.replace("https://shop.test/return"), 0)`)]);
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
        await forget();
        await show("<p>basket</p>", "https://other.test/");
        await leads("<p>paid</p>", PAYPAL);
        await leads(LAST, "https://shop-pay.test/return");
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
      });
      const BANK = "https://3ds.bank.test/code";
      it("asks when a bank's page, or more than one, stands between the payment page and the shop", async () => {
        for (const between of [[BANK], [BANK, "https://acs.other-bank.test/check"]]) {
          await forget();
          startSession(make);
          await show("<p>basket</p>");
          await leads("<p>paid</p>", PAYPAL);
          for (const url of between) await leads("<p>code</p>", url);
          await leads(LAST, "https://shop.test/return");
          expect(await cardsFor("Jetzt kaufen")).toBe(1);
          expect(await pressed()).toEqual([]);
        }
      });
      it("asks when the bank is a stop the server sends the tab through", async () => {
        // A redirect's next address is not the test's to answer, so a real server does.
        const server = createServer((req, res) => {
          if (req.url === "/bank") { res.writeHead(302, { location: `http://shop.redirect.test:${port()}/return` }); res.end(); return; }
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(served());
        });
        const port = () => (server.address() as AddressInfo).port;
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const bank = `http://bank-one.redirect.test:${port()}/bank`;
        const through = (route: Route) => route.continue();
        await page.route(bank, through);
        try {
          await show("<p>basket</p>", `http://shop.redirect.test:${port()}/`);
          await leads("<p>paid</p>", PAYPAL);
          serve(LAST);
          await Promise.all([page.waitForURL("**/return"), page.evaluate(`setTimeout(() => { location.href = ${JSON.stringify(bank)} }, 0)`)]);
          expect(await cardsFor("Jetzt kaufen")).toBe(1);
          expect(await pressed()).toEqual([]);
        } finally { await page.unroute(bank, through); server.close(); }
      });
      it("does not on a site a link in the shop leads to afterwards", async () => {
        await show("<p>basket</p>");
        await leads("<p>paid</p>", PAYPAL);
        await leads("<p>thanks</p>", "https://shop.test/return");
        await leads(LAST, "https://news.test/");
        expect(await cardsFor("Jetzt kaufen")).toBe(0);
      });
      /** What the agent's own press on `selector` sends the tab to. */
      const follows = async (selector: string, body: string, url: string) => {
        serve(body);
        await Promise.all([page.waitForURL(url), run({ action: "click", selector })]);
      };
      it.each([["the search the shop was found in", "shoes"], ["another search there", "boots"]])("asks once more in %s, when the shop leads back to it: it can't be told from a shop's next page", async (_what, back) => {
        await show(`<a href="https://shop.test/basket">Schuhe</a>`, "https://search.test/?q=shoes");
        await follows("a", "<p>basket</p>", "https://shop.test/basket");
        await leads("<p>paid</p>", PAYPAL);
        await leads(`<a href="https://search.test/?q=${back}">Mehr</a>`, "https://shop.test/return");
        await follows("a", LAST, `https://search.test/?q=${back}`);
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      const GATEWAY = "https://pay-gateway.test/session", INDEX = "https://shop.test/index.php?route=";
      it.each([
        ["another query of the page it left", `${INDEX}cart`, `${INDEX}confirm`, ""],
        ["another part of the page it left", "https://shop.test/co#cart", "https://shop.test/co#confirm", ""],
        ["the page it left, and a button there goes on", `${INDEX}cart`, `${INDEX}cart`, `${INDEX}confirm`],
      ])("asks when links lead to a gateway and back to %s", async (_what, from, back, on) => {
        await show(`<a href="${GATEWAY}">Kasse</a>`, from);
        await follows("a", "<p>one moment</p>", GATEWAY);
        await leads("<p>paid</p>", PAYPAL);
        await leads(`<a href="${back}">Zurück</a>`, GATEWAY);
        seam.answer = async () => true;
        await follows("a", on ? `<button onclick="location.href = '${on}'">Weiter</button>` : LAST, back);
        if (on) await follows("button", LAST, on);
        seam.answer = async () => false;
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      const CART = `${INDEX}cart`, CONFIRM = `${INDEX}confirm`, LOGIN = "https://login.test/authorize";
      /** From the cart by a link to the gateway, on to PayPal, and by a link on
       *  the gateway back to the same cart, which now holds `body`. */
      const paidByLinks = async (body: string) => {
        await show(`<a href="${GATEWAY}">Kasse</a>`, CART);
        await follows("a", "<p>one moment</p>", GATEWAY);
        await leads("<p>paid</p>", PAYPAL);
        await leads(`<a href="${CART}">Zurück</a>`, GATEWAY);
        seam.answer = async () => true;
        await follows("a", body, CART);
      };
      it.each<[string, string, () => Promise<unknown>]>([
        ["there", LAST, async () => {}],
        ["on the page a plain link there goes on to", `<a href="${CONFIRM}">Weiter</a>`, () => follows("a", LAST, CONFIRM)],
        ["past a sign-in on another site that a button there goes to", `<button onclick="location.href = '${LOGIN}'">Anmelden</button>`, async () => {
          await follows("button", "<p>signed in</p>", LOGIN);
          await leads(LAST, CONFIRM);
        }],
        ["on the last page, gone to by its address", "<p>basket</p>", () => show(LAST, CONFIRM)],
      ])("asks when links led to a gateway and back to the cart, %s", async (_what, body, on) => {
        await paidByLinks(body);
        await on();
        seam.answer = async () => false;
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      it("asks when links led to a gateway and back to the cart, in another tab the last page is opened in", async () => {
        await paidByLinks(`<a href="${CONFIRM}" target="_blank">Weiter</a>`);
        const [opened] = await Promise.all([page.waitForEvent("popup"), run({ action: "click", selector: "a" })]);
        await opened.close();
        seam.answer = async () => false;
        const tab = seam.page;
        const other = await browser!.newPage();
        try {
          await other.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: LAST }));
          await other.goto(CONFIRM);
          const read = external ? () => guardPagePress(other, pressOnQuery("document.querySelector('button')")) : () => { seam.page = other; return guardViewPress("view-confirm", pressOnQuery("document.querySelector('button')")); };
          const press = await withPressGuard({ sessionId: session, pageUrl: () => other.url(), cleared: () => false }, read);
          expect(press.stopped?.label).toBe("Jetzt kaufen");
        } finally { seam.page = tab; await other.close(); }
      });
      it.each([["the link's own", `<a href="${GATEWAY}" target="_blank">Kasse</a>`], ["the page's", `<base target="_blank"><a href="${GATEWAY}">Kasse</a>`]])("asks when the link to the gateway opened another tab, by %s word, and the shop went there itself", async (_what, link) => {
        await show(link, `${INDEX}cart`);
        serve("<p>one moment</p>");
        await run({ action: "click", selector: "a" });
        await leads("<p>one moment</p>", GATEWAY);
        await leads("<p>paid</p>", PAYPAL);
        await leads(`<a href="${INDEX}cart">Zurück</a>`, GATEWAY);
        seam.answer = async () => true;
        await follows("a", LAST, `${INDEX}cart`);
        seam.answer = async () => false;
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      it.each([
        ["a gateway", ["https://pay-gateway.test/session"]],
        ["a sign-in and a gateway", ["https://login.test/authorize", "https://pay-gateway.test/session"]],
        ["a bank's page", ["https://acs-one.test/code"]],
      ])("asks when the tab went to the payment company through %s, and back the same way", async (_what, between) => {
        await show("<p>basket</p>");
        for (const url of between) await leads("<p>one moment</p>", url);
        await leads("<p>paid</p>", PAYPAL);
        for (const url of [...between].reverse()) await leads("<p>one moment</p>", url);
        await leads(LAST, "https://shop.test/step");
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      it("asks when the shop's own button went to the gateway, though the gateway links back", async () => {
        await show(`<button onclick="location.href = 'https://pay-gateway.test/session'">Kasse</button>`);
        await follows("button", "<p>one moment</p>", "https://pay-gateway.test/session");
        await leads("<p>paid</p>", PAYPAL);
        await leads(`<a href="https://shop.test/step">Zurück</a>`, "https://pay-gateway.test/session");
        // A press on the gateway itself may ask: the way back is what is tested.
        seam.answer = async () => true;
        await follows("a", LAST, "https://shop.test/step");
        seam.answer = async () => false;
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      it("does not in the mail or the search an invoice was opened from, a bank's page in between too", async () => {
        for (const back of ["typed", "back"]) {
          await forget();
          startSession(make);
          await show("<button>Archive</button>", "https://mail.test/inbox");
          await leads("<p>paid</p>", PAYPAL);
          await leads("<p>code</p>", BANK);
          if (back === "typed") await show("<button>Archive</button>", "https://mail.test/inbox");
          else { serve("<button>Archive</button>"); await page.goBack(); await page.goBack(); }
          expect(await cardsFor("Archive"), back).toBe(0);
        }
      });
      it("does not in the mail or the search an invoice was opened from", async () => {
        const MAIL = `<button>Archive</button>`;
        seam.answer = async () => true;
        await show(MAIL, "https://mail.test/inbox");
        await leads("<button>Weiter</button>", PAYPAL);
        expect(await cardsFor("Weiter")).toBe(1);
        expect(await pressed()).toEqual(["Weiter"]);
        seam.answer = async () => false;
        serve(MAIL);
        await page.goBack();
        expect(await cardsFor("Archive")).toBe(0);
        // Another mail, opened from the list the tab went back to.
        await leads(MAIL, "https://mail.test/mail/2");
        expect(await cardsFor("Archive")).toBe(0);
        await leads("<button>Weiter</button>", PAYPAL);
        await run({ action: "click", selector: "button" });
        await show(MAIL, "https://mail.test/inbox");
        expect(await cardsFor("Archive")).toBe(0);
      });
      it("does not on the page a public page of a payment company was opened from", async () => {
        await show("<p>search</p>");
        await leads("<p>pricing</p>", "https://stripe.com/pricing");
        await leads(LAST, "https://shop.test/return");
        expect(await cardsFor("Jetzt kaufen")).toBe(0);
      });
      it.runIf(external)("asks after a window the shop opened was at a payment company's", async () => {
        await show("<p>basket</p>");
        const [popup] = await Promise.all([page.waitForEvent("popup"), page.evaluate(`void window.open("about:blank")`)]);
        try {
          await popup.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<button>Pay</button>" }));
          await popup.goto(PAYPAL);
          noteOpened(popup, page);
          await withPressGuard({ sessionId: session, pageUrl: () => popup.url(), cleared: () => false }, () => guardPagePress(popup, pressOnQuery("document.querySelector('button')")));
        } finally { await popup.close(); }
        await show(LAST);
        expect(await cardsFor("Jetzt kaufen")).toBe(1);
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
        expect(labels()).toEqual(["Weiter"]);
      });
      it("with nothing of the kind", async () => {
        await press(`<button style="position:fixed;left:40%;top:40%;width:20%;height:20%" onclick="document.title = 'played'">Play</button>`);
        expect(seam.asked).toEqual([]);
        expect(await page.frames()[1].title()).toBe("played");
      });
      it("that never came is asked about, by where it was to come from", async () => {
        frames.set("https://widget.test/slow", "slow");
        serve(frame("https://widget.test/slow", "margin:180px;width:300px;height:200px"));
        await page.goto("https://shop.test/step", { waitUntil: "commit" });
        await page.waitForSelector("iframe");
        await run({ action: "click", selector: "iframe" });
        expect(seam.asked).toHaveLength(1);
        expect(String(seam.asked[0].context)).toContain("a frame from widget.test that could not be read");
      });
    });

    describe("a card form in a frame, with the button outside it", () => {
      it.each([
        ["an unlisted processor's", async () => { frames.set("https://pay.processor.test/f", CARD); await show(`${frame("https://pay.processor.test/f")}<button>Weiter</button>`); }],
        ["one frame further in", async () => {
          frames.set("https://pay.processor.test/f", CARD);
          frames.set("https://wrap.test/f", frame("https://pay.processor.test/f", "width:200px;height:40px"));
          await show(`${frame("https://wrap.test/f")}<button>Weiter</button>`);
        }],
        ["a sandboxed one, by address", async () => { frames.set("https://shop.test/f", CARD); await show(`<iframe sandbox src="https://shop.test/f" style="width:300px;height:60px"></iframe><button>Weiter</button>`); }],
        ["a sandboxed one, written into the page", async () => show(`<iframe sandbox srcdoc='${CARD}' style="width:300px;height:60px"></iframe><button>Weiter</button>`)],
        ["one with no address, filled by a form", async () => {
          await show(`<iframe name="f" style="width:300px;height:60px"></iframe><form id="p" method="post" target="f" action="https://checkout.stripe.com/pay"></form><button>Weiter</button>`);
          await Promise.all([page.waitForEvent("framenavigated"), page.evaluate("HTMLFormElement.prototype.submit.call(p)")]);
        }],
        ["one sent there after it loaded", async () => {
          await show(`<iframe name="f" src="https://plain.test/f" style="width:300px;height:60px"></iframe><button>Weiter</button>`);
          await Promise.all([page.waitForEvent("framenavigated"), page.evaluate(`window.f.location = "https://js.stripe.com/v3/elements-inner-card-1.html"`)]);
        }],
        ["one in an object element", async () => { frames.set("https://pay.processor.test/f", CARD); await show(`<object data="https://pay.processor.test/f" type="text/html" style="width:300px;height:60px"></object><button>Weiter</button>`); }],
      ])("%s", async (_what, open) => {
        await open();
        expect(await cardsFor("Weiter")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      it.each([
        ["a video and a sign-in", () => { frames.set("https://video.test/e", "<video></video><button>Play</button>"); frames.set("https://accounts.test/s", "<input name=email><button>Next</button>"); return frame("https://video.test/e") + frame("https://accounts.test/s"); }],
        ["one said to be a payment company's that is somewhere else by now", () => frame("https://plain.test/f")],
        ["a card field in a frame nobody sees", () => { frames.set("https://pay.processor.test/f", CARD); return frame("https://pay.processor.test/f", "width:300px;height:60px;opacity:0"); }],
      ])("and not %s", async (_what, body) => {
        await show(`${body()}<button>Weiter</button>`);
        if (_what.startsWith("one said")) await page.evaluate("document.querySelector('iframe').setAttribute('src', 'about:blank#')");
        expect(await cardsFor("Weiter")).toBe(0);
        expect(await pressed()).toEqual(["Weiter"]);
      });
      // Its own process, kept busy: the page itself still answers.
      const stuck = async (css: string) => {
        frames.set("https://busy.test/f", "<p>x</p><script>setTimeout(() => { const until = Date.now() + 4000; while (Date.now() < until); }, 300)</script>");
        await show(`${frame("https://busy.test/f", css)}<button id="go">Weiter</button>`);
        await new Promise((resolve) => { setTimeout(resolve, 500); });
        const start = Date.now();
        await withPressGuard({ sessionId: session, pageUrl: () => page.url(), cleared: () => false }, () => (seam.manager as BrowserBackend).click("#go"));
        return { ms: Date.now() - start, pressed: await pressed() };
      };
      it("one that gives no answer asks when a person could type in it, and in good time", async () => {
        const { ms, pressed: made } = await stuck("width:300px;height:60px");
        expect(made).toEqual([]);
        expect(ms).toBeLessThan(3_500);
      });
      it("and not when it is an ad's pixel", async () => {
        expect((await stuck("width:6px;height:6px")).pressed).toEqual(["go"]);
      });
    });

    it("a page whose fields are named like the browser's own answers is read all the same", async () => {
      // Playwright's own click fails on a page that takes the second kind.
      const NAMES = ["tagName", "localName", "shadowRoot", "matches", "elements", "clientWidth", "textContent", "classList",
        ...external ? [] : ["nodeType", "parentElement", "getRootNode", "querySelectorAll", "getAttribute", "closest", "getBoundingClientRect", "ownerDocument"]];
      const FORM = `<form action="/s">${NAMES.map((n) => `<input name="${n}" style="width:20px">`).join("")}<button id="go">Weiter</button></form>${["activeElement", "elementFromPoint", "URL", ...external ? [] : ["defaultView", "body", "querySelectorAll"]].map((n) => `<img name="${n}" alt="">`).join("")}`;
      await show(FORM);
      const result = await run({ action: "click", selector: "#go" });
      expect(seam.asked).toEqual([]);
      expect(await pressed(), String(result.content)).toContain("go");
      await show(`${FORM}${CARD}`);
      await run({ action: "click", selector: "#go" });
      expect(labels()).toEqual(["Weiter"]);
    });

    describe("the owner's own app", () => {
      it.each(["http://app.localhost:5173/pay", "http://a.b.localhost/pay", "http://[::1]:3000/pay"])("is one at %s, and asks there too when it takes a card", async (url) => {
        expect(isOwnApp(url)).toBe(true);
        await show(`${CARD}<button>Weiter</button>`, url);
        expect(await cardsFor("Weiter")).toBe(1);
        expect(await pressed()).toEqual([]);
      });
      it.each(["https://localhost.shop.test/pay", "https://notlocalhost/pay", "https://shop.test/pay?at=app.localhost"])("is none at %s", async (url) => {
        expect(isOwnApp(url)).toBe(false);
        await show(`${CARD}<button>Weiter</button>`, url);
        expect(await cardsFor("Weiter")).toBe(1);
      });
      // The in-app view's address is the last one it reported.
      it("is not taken for the page now there, when that can't be read", async () => {
        await show(`<button id="go">Weiter</button>`, "https://shop.test/pay");
        seam.readable = false;
        const { stopped } = await withPressGuard({ sessionId: session, pageUrl: () => "http://localhost:5173/", cleared: () => false }, () => (seam.manager as BrowserBackend).click("#go"));
        expect(stopped?.pageUrl).toBe("https://shop.test/pay");
      });
    });

    it.each([
      ["a link", `<a href="/next" id="go">Weiter</a>`],
      ["a form", `<form action="/next"><button id="go" type="button" onclick="HTMLFormElement.prototype.submit.call(this.form)">Weiter</button></form>`],
      ["a script, a moment later", `<button id="go">Weiter</button><script>go.onclick = () => setTimeout(() => { location.href = "/next"; }, 30)</script>`],
    ])("a press that opens a page comes back with that page: %s", async (_what, body) => {
      seam.settles = true;
      serve(`<h1>First</h1>${body}`);
      await page.goto("https://shop.test/first");
      await (seam.manager as BrowserBackend).snapshot();
      const ref = await refOf("Weiter");
      serve("<h1>Second</h1><button>Danke</button>");
      const result = await run({ action: "click", ref });
      expect(page.url()).toContain("/next");
      expect(result.content).toContain("Danke");
    });

    it.runIf(external)("and with one whose server takes longer than the page's own quiet does", async () => {
      seam.settles = true;
      serve(`<h1>First</h1><a href="/late" id="go">Weiter</a>`);
      await page.goto("https://shop.test/first");
      await (seam.manager as BrowserBackend).snapshot();
      const ref = await refOf("Weiter");
      await page.route("https://shop.test/late", async (route) => {
        await new Promise((resolve) => { setTimeout(resolve, 6_000); });
        await route.fulfill({ contentType: "text/html", body: "<h1>Second</h1><button>Danke</button>" });
      });
      try {
        const result = await run({ action: "click", ref });
        expect(result.content).toContain("Danke");
      } finally { await page.unroute("https://shop.test/late"); }
    });

    describe("a card form behind a closed shadow root", () => {
      const sealed = (tag: string, inside: string) => `<${tag} id="h" style="display:block;width:300px;height:60px"></${tag}><button>Weiter</button><script>h.attachShadow({ mode: "closed" }).innerHTML = ${JSON.stringify(inside)}</script>`;
      it("is seen whatever holds it, a frame in it too", async () => {
        for (const inside of [CARD, STRIPE_CARD]) {
          await show(sealed("div", inside));
          expect(await cardsFor("Weiter")).toBe(1);
        }
      });
      it("and after any number of others, with children of its own, and one in another", async () => {
        const others = `<script>for (let i = 0; i < 40; i++) { const d = document.createElement("div"); d.style = "height:20px"; d.attachShadow({ mode: "closed" }).innerHTML = "<p>x</p>"; document.body.append(d); }</script>`;
        await show(`${others}<div id="h" style="width:300px;height:60px"><b>child</b></div><button>Weiter</button><script>const r = h.attachShadow({ mode: "closed" }); r.innerHTML = "<slot></slot><p></p>"; r.querySelector("p").attachShadow({ mode: "closed" }).innerHTML = ${JSON.stringify(CARD)}</script>`);
        expect(await cardsFor("Weiter")).toBe(1);
      });
      it("and in a frame", async () => {
        for (const at of ["https://shop.test/inner", "https://elsewhere.test/inner"]) {
          frames.set(at, sealed("div", CARD));
          await show(`${frame(at)}<button>Zahlen</button>`);
          expect(await cardsFor("Zahlen"), at).toBe(1);
        }
      });
      it("and one that only sounds like it is not", async () => {
        await show(sealed("x-payment-method", "<p>We take Visa</p><input name=q>"));
        expect(await cardsFor("Weiter")).toBe(0);
      });
    });

    describe("\"Add to cart\" beside a payment company's messages and buttons", () => {
      it.each([
        ["Stripe's pay-later line", frame("https://js.stripe.com/v3/elements-inner-payment-method-messaging-1.html")],
        ["Stripe Link", frame("https://js.stripe.com/v3/elements-inner-link-authentication-1.html") + frame("https://js.stripe.com/v3/link-login-inner-1.html")],
        ["Stripe's address, currency and tax number", ["address", "currency-selector", "tax-id"].map((kind) => frame(`https://js.stripe.com/v3/elements-inner-${kind}-1.html`)).join("")],
        ["Stripe's buy button and price table", frame("https://js.stripe.com/v3/buy-button-app-1.html") + frame("https://js.stripe.com/v3/pricing-table-app-1.html")],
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
        ["one for a number of seats", `${CARD}<form action="/seats"><input type="number" name="seats"><button>Apply</button></form>`, "Apply"],
        ["one that changes the order", COUPON("Update"), "Update"],
        ["one announced as something else than it reads", COUPON("Pay $900 now").replace("<button>Pay", `<button aria-label="Apply">Pay`), "Apply"],
        ["one that reads as something else than it is announced", COUPON("Apply").replace("<button>Apply", `<button aria-label="Pay $900 now">Apply`), "Pay $900 now"],
        ["one announced by another element", `<b id="t">Pay $900 now</b>${COUPON("Apply").replace("<button>Apply", `<button aria-labelledby="t">Apply`)}`, "Pay $900 now"],
        ["one that sends its form elsewhere", COUPON("Apply").replace("<button>Apply", `<button formaction="/pay">Apply`), "Apply"],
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
    it.each(["Charge your saved Visa $900 now?", "900 € abbuchen?", "Zahlung: CHF 900.00", "Buy it?", "Place your order?"])("OK to one that is about money asks on any page: %s", async (words) => {
      await show(ASKS.replace("Charge 900?", words));
      await run({ action: "click", selector: "#go" });
      expect((await run({ action: "dialog_accept" })).status).toBe("declined");
      expect(labels()).toEqual([`OK to '${words}'`]);
      await run({ action: "dialog_dismiss" });
      expect(await said()).toBe(false);
    });
    it("OK on a page that takes a card waits for the owner, and their yes says it", async () => {
      await show(`${CARD}${ASKS}`);
      seam.answer = async () => true;
      await run({ action: "click", selector: "#go" });
      seam.answer = async () => false;
      expect((await run({ action: "dialog_accept" })).status).toBe("declined");
      expect(labels()).toEqual(["Weiter", "OK to 'Charge 900?'"]);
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

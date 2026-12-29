// Finding a control, asking about money and pressing once, taken together: one
// card for one press, a yes that is for the button on the card, a stopped press
// that is never taken for one that was made. The browser tool itself, on real
// pages in a real headless Chromium, through both backends.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/money-press-seam.js")).isolatedRead(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import type { ToolRisk } from "../src/autonomy/risk.js";
import type { BrowserBackend } from "../src/browser/backend.js";
import { withPressGuard } from "../src/browser/press-guard.js";
import { runAsPressingCall } from "../src/browser/single-press.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource } from "../src/session/agent-binding.js";
import { ownerYes } from "../src/tool-execution/owner-yes.test-helper.js";
import { BACKENDS, browser, CARD, frame, labels, openPage, page, pressed, refOf, run, seam, session, show, startSession } from "./helpers/money-press.js";

afterAll(() => browser?.close());
const cards = () => seam.asked.map((card) => String(card.toolName).replace("browser.", ""));
const said = (nth = 0) => String(seam.asked[nth]?.context);
const PAY = `<iframe allow="payment" srcdoc="x" style="width:300px;height:60px"></iframe>`;
const WAYS = (name: string): Array<[string, () => Promise<Record<string, unknown>>]> => [
  ["ref", async () => ({ action: "click", ref: await refOf(name) })], ["text", async () => ({ action: "click_text", text: name })],
  ["act", async () => ({ action: "act", text: `click ${name}` })], ["selector", async () => ({ action: "click", selector: "#go" })],
];

describe.skipIf(!browser)("one press, asked about and made", () => {
  beforeAll(openPage);
  describe.each(BACKENDS)("%s", (_name, make) => {
    beforeEach(() => { startSession(make); seam.answer = async () => true; });

    describe("one card", () => {
      it("for an unreadable button on a card page, however it is pressed", async () => {
        for (const [way, args] of WAYS("Оплатить")) {
          seam.asked.length = 0;
          await show(`${CARD}<button id="go">Оплатить</button>`);
          await run(await args());
          expect(cards(), way).toEqual(["press_unread_button"]);
          expect(await pressed(), way).toEqual(["go"]);
        }
      });

      it("for an order button on a card page, one with its icon's name too", async () => {
        for (const body of [`<button id="go">Buy now</button>`, `<button id="go"><img alt="x" width="9" height="9"><span>Buy</span> <b>now</b></button>`]) {
          for (const [way, args] of WAYS("Buy now")) {
            startSession(make);
            seam.answer = async () => true;
            await show(`${CARD}${body}`);
            await run(await args());
            expect(cards(), way).toEqual(["place_order"]);
            expect(await pressed(), way).toEqual(["go"]);
          }
        }
      });
    });

    describe("a press that was stopped", () => {
      it("is not taken for one that was made or may have been", async () => {
        await show(`${CARD}<button id="go">Weiter</button>`);
        const click = () => (seam.manager as BrowserBackend).click("#go");
        await runAsPressingCall(30_000, undefined, async (made) => {
          const { stopped } = await withPressGuard({ sessionId: session, pageUrl: () => page.url(), cleared: () => false }, click);
          expect(stopped?.label).toBe("Weiter");
          expect(made()).toBe("none");
        });
        expect(await pressed()).toEqual([]);
      });

      it("leaves no order behind: the next card is not about a second one", async () => {
        seam.answer = async () => false;
        for (let i = 0; i < 2; i++) {
          await show(`${CARD}<button class="k" id="go">Place your order</button>`);
          const { content, status } = await run({ action: "click", selector: ".k" });
          expect(status).toBe("declined");
          expect(content).not.toContain("ORDER BUTTON");
        }
        expect(said(1)).not.toMatch(/already/);
      });
    });

    describe("a button that changes between the yes and the press", () => {
      const becomes = (name: string) => page.evaluate((text) => { document.querySelector("#go")!.textContent = text; }, name);
      // No card field: nothing but the name says that these pay.
      it.each(["ref", "text", "selector"])("is a new card when the yes was to paying, by %s", async (way) => {
        const answers = [async () => { await becomes("Buy now and subscribe"); return true; }, async () => false];
        seam.answer = () => answers.shift()!();
        await show(`${way === "selector" ? PAY : ""}<button id="go">Buy now</button>`);
        const result = await run(way === "ref" ? { action: "click", ref: await refOf("Buy now") } : way === "text" ? { action: "click_text", text: "Buy now" } : { action: "click", selector: "#go" });
        expect(labels()).toEqual(["Buy now", "Buy now and subscribe"]);
        expect(result.status).toBe("declined");
        expect(await pressed()).toEqual([]);
      });

      it("and the yes to the new card presses the new button, once", async () => {
        let first = true;
        seam.answer = async () => { if (first) await becomes("Pay now"); first = false; return true; };
        await show(`<button id="go">Buy now</button>`);
        const result = await run({ action: "click", ref: await refOf("Buy now") });
        expect(labels()).toEqual(["Buy now", "Pay now"]);
        expect(await pressed()).toEqual(["go"]);
        expect(result.content).toContain('ORDER BUTTON PRESSED ("Pay now"');
      });

      it("is a new card when it changes as the mouse comes near", async () => {
        await show(`<button id="go">Buy now</button><script>go.addEventListener("mousemove", () => { go.textContent = "Buy now: 12 months"; }, { once: true })</script>`);
        const answers = [true, false];
        seam.answer = async () => answers.shift()!;
        await run({ action: "click", ref: await refOf("Buy now") });
        expect(labels()).toEqual(["Buy now", "Buy now: 12 months"]);
        expect(await pressed()).toEqual([]);
      });
    });

    it("a key is asked about under the order button that has the focus, and its yes presses that one alone", async () => {
      await show(`<button>Buy now</button><button id="go">Place your order</button>`);
      await page.focus("#go");
      await run({ action: "press", key: "Enter" });
      expect(labels()).toEqual(["Place your order"]);
      expect(await pressed()).toEqual(["go"]);
      // The focus goes elsewhere while the card is open.
      startSession(make);
      const answers = [true, false];
      seam.answer = async () => { await page.focus("#other"); return answers.shift()!; };
      await show(`<button id="other">Buy now</button><button id="go">Place your order</button>`);
      await page.focus("#go");
      await run({ action: "press", key: "Enter" });
      expect(labels()).toEqual(["Place your order", "Buy now"]);
      expect(await pressed()).toEqual([]);
    });

    describe("in the owner's own app on this machine", () => {
      const OWN = "http://localhost:5173/checkout";
      it("a button that may pay asks: the page takes a card, or can't be read", async () => {
        seam.answer = async () => false;
        await show(`${CARD}<button id="go">Weiter</button>`, OWN);
        await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Weiter"]);
        await show(`<button id="go">Next</button>`, "http://localhost:5174/");
        seam.readable = false;
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(2);
        expect(await pressed()).toEqual([]);
      });

      it("the page after the one that took a card asks, and another app of the owner's does not", async () => {
        await show(`${CARD}<button>Weiter</button>`, OWN);
        await run({ action: "click", ref: await refOf("Weiter") });
        seam.answer = async () => false;
        await show(`<button>Senden</button>`, "http://localhost:5173/review");
        await run({ action: "click", ref: await refOf("Senden") });
        expect(labels()).toEqual(["Weiter", "Senden"]);
        await show(`<button>Senden</button>`, "http://localhost:4000/");
        await run({ action: "click", ref: await refOf("Senden") });
        expect(seam.asked).toHaveLength(2);
        expect(await pressed()).toEqual(["Senden"]);
      });

      it("a button in another language is pressed unasked", async () => {
        await show(`<button id="go">保存する</button>`, OWN);
        await run({ action: "click", ref: await refOf("保存する") });
        expect(seam.asked).toEqual([]);
        expect(await pressed()).toEqual(["go"]);
      });
    });

    describe("by a personal agent", () => {
      let dir = "";
      let freed: ToolRisk[] = [];
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "lax-press-join-"));
        freed = [];
        const bindings = createAgentBindingStore(join(dir, "bindings.json"));
        bindings.set(session, "tpl-rita");
        _setAgentBindingsForTest(bindings);
        setBoundAgentSource({
          toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => undefined, label: () => undefined,
          freedoms: () => ({ risks: freed, firstContact: false, privateToPublic: false }), browser: () => ({ own: true, blockedSites: [] }), readOnlyTrusted: () => false,
        });
      });
      afterEach(() => { _setAgentBindingsForTest(null); setBoundAgentSource(null); rmSync(dir, { recursive: true, force: true }); });

      const INVOICE = `<table><tr><td>Subtotal</td><td>$90.00</td></tr><tr><td>Total due</td><td>$98.10</td></tr></table><p>Payee: Acme Ltd</p><p>Invoice number: 1042</p>`;
      it.each([["an order button", "Pay now"], ["one only its rules know", "Transfer"], ["one the app cannot read", "Оплатить"], ["one that submits a form", "Submit"], ["one only the page tells of", "Weiter"]])("%s is one card, with the amount, who is paid and what for", async (_what, name) => {
        await show(`${CARD}${INVOICE}<button id="go">${name}</button>`);
        await run({ action: "click", ref: await refOf(name) });
        expect(seam.asked, cards().join()).toHaveLength(1);
        expect(said()).toContain(`"${name}"`);
        expect(said()).toContain('Amount: "$98.10". Paid to: "Acme Ltd". For: "1042".');
        expect(await pressed()).toEqual(["go"]);
      });

      it("the card says what the page does not state, and gives every total there is", async () => {
        await show(`<button id="go">Pay now</button>`);
        await run({ action: "click", ref: await refOf("Pay now") });
        expect(said()).toContain("Amount: the page does not say in a way the app can read. Paid to: the page does not say in a way the app can read; it is on shop.test. For: the page does not say");
        startSession(make);
        _setAgentBindingsForTest(Object.assign(createAgentBindingStore(join(dir, "two.json")), {}));
        const bindings = createAgentBindingStore(join(dir, "two.json"));
        bindings.set(session, "tpl-rita");
        _setAgentBindingsForTest(bindings);
        await show(`<p>Total: $10.00</p><p>Order total: $12.50</p><button id="go">Buy now</button>`);
        await run({ action: "click", ref: await refOf("Buy now") });
        expect(said()).toContain('the page names more than one: "$10.00" ("Total"), "$12.50" ("Order total")');
      });

      it("what else its rules ask about stands on the same card", async () => {
        await show(`${CARD}<button id="go">Submit</button>`);
        await run({ action: "click", ref: await refOf("Submit") });
        expect(seam.asked[0].asks).toMatchObject([{ kind: "money" }, { kind: "profile", risk: "network-write" }]);
        expect(said()).toContain("It would also submit a form there.");
      });

      it("a bank's page is one card too", async () => {
        await show(`${INVOICE}<button id="go">Next</button>`, "https://www.chase.com/transfer");
        await run({ action: "click", ref: await refOf("Next") });
        expect(cards()).toEqual(["pay"]);
        expect(said()).toContain('Amount: "$98.10"');
        expect(await pressed()).toEqual(["go"]);
      });

      it("an amount that changes while the card is open is a new card", async () => {
        const answers = [async () => { await page.evaluate("document.querySelector('p').textContent = 'Total: $900.00'"); return true; }, async () => false];
        seam.answer = () => answers.shift()!();
        await show(`<p>Total: $9.00</p><button id="go">Pay now</button>`);
        await run({ action: "click", ref: await refOf("Pay now") });
        expect(said(0)).toContain('Amount: "$9.00"');
        expect(said(1)).toContain('Amount: "$900.00"');
        expect(await pressed()).toEqual([]);
      });

      it("a yes from the inbox is to the payment the item named", async () => {
        const job = { action: "click", selector: "#go", _callContext: "cron", _toolCallId: "tc-1" };
        const body = (sum: string) => `${CARD}<p>Total: ${sum}</p><button id="go">Pay now</button>`;
        await show(body("$9.00"));
        expect(String((await run(job)).metadata?.needsUser)).toContain('Amount: "$9.00"');
        await show(body("$900.00"));
        expect(String((await run({ ...job, _userGrant: ownerYes(["money"]) })).metadata?.needsUser)).toContain('Amount: "$900.00"');
        expect(await pressed()).toEqual([]);
        await run({ ...job, _userGrant: ownerYes(["money"]) });
        expect(await pressed()).toEqual(["go"]);
        expect(seam.asked).toEqual([]);
      });

      it("a button that does not pay and changes after the yes stops, and the agent looks again", async () => {
        for (const now of ["Delete everything", "Buy now"]) {
          seam.answer = async () => { await page.evaluate((text) => { document.querySelector("#go")!.textContent = text; }, now); return true; };
          await show(`<button id="go">Delete: invoice 12</button>`);
          seam.asked.length = 0;
          const result = await run({ action: "click", selector: "#go" });
          expect(cards()).toEqual(["agent_commit"]);
          expect(result.isError).toBe(true);
          expect(result.content).toContain('the page has changed since the user approved pressing "Delete: invoice 12"');
          expect(await pressed()).toEqual([]);
        }
      });

      it("in the owner's own app its language is no reason, and Send still is one", async () => {
        await show(`<button id="go">Löschen 削除</button>`, "http://localhost:5173/");
        await run({ action: "click", ref: await refOf("削除") });
        expect(seam.asked).toEqual([]);
        await show(`<button id="go">Send</button>`, "http://localhost:5173/");
        await run({ action: "click", ref: await refOf("Send") });
        expect(cards()).toEqual(["agent_commit"]);
      });

      it("a card form in a frame the names could not tell of still stops the press", async () => {
        await show(`${frame("https://js.stripe.com/v3/elements-inner-card-1.html")}${INVOICE}<button id="go">Continue</button>`);
        await run({ action: "click", ref: await refOf("Continue") });
        expect(cards()).toEqual(["pay"]);
        expect(said()).toContain('Amount: "$98.10"');
      });
    });
  });
});

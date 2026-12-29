// A yes covers what its card showed: the button, the page it stood on, and for a
// personal agent the payment. Whatever is another by the time of the press is
// asked about anew, or stopped. The browser tool itself, on real pages in a real
// headless Chromium, through both backends.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/money-press-seam.js")).isolatedRead(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource } from "../src/session/agent-binding.js";
import { ownerYes } from "../src/tool-execution/owner-yes.test-helper.js";
import { BACKENDS, browser, CARD, frames, labels, openPage, page, pressed, refOf, run, seam, session, show, startSession } from "./helpers/money-press.js";

afterAll(() => browser?.close());
const cards = () => seam.asked.map((card) => String(card.toolName).replace("browser.", ""));
const said = (nth = 0) => String(seam.asked[nth]?.context);
/** Answers in turn, each after `first` has happened to the page. */
const answers = (...each: Array<[boolean, (() => Promise<unknown>)?]>) => { seam.answer = async () => { const [yes, first] = each.shift() ?? [false]; await first?.(); return yes; }; };
const inPage = (script: string) => () => page.evaluate(script);
const BANK = "https://www.chase.com/transfer";
type Args = Record<string, unknown>;
const WAYS = (name: string): Array<[string, () => Promise<Args>]> => [
  ["ref", async () => ({ action: "click", ref: await refOf(name) })], ["text", async () => ({ action: "click_text", text: name })],
  ["act", async () => ({ action: "act", text: `click ${name}` })], ["selector", async () => ({ action: "click", selector: "#go" })],
  ["key", async () => { await page.focus("#go"); return { action: "press", key: "Enter" }; }],
];
const WAY_NAMES = WAYS("").map(([way]) => way);
const argsFor = (way: string, name: string) => WAYS(name).find(([one]) => one === way)![1]();
/** The page goes elsewhere while the card is open, by its own doing. */
const goesTo = (body: string, url: string) => async () => { await show(body, url); await page.focus("#go").catch(() => {}); };

describe.skipIf(!browser)("what a yes covers", () => {
  beforeAll(openPage);
  describe.each(BACKENDS)("%s", (_name, make) => {
    beforeEach(() => { startSession(make); });

    describe("the page it was given on", () => {
      const BUY = `${CARD}<button id="go">Buy now</button>`;
      it.each(WAY_NAMES)("the same button on another site is a new card (%s)", async (way) => {
        await show(BUY);
        const args = await argsFor(way, "Buy now");
        answers([true, goesTo(BUY, "https://other.test/step")], [false]);
        await run(args);
        expect(cards()[0]).toBe("place_order");
        // A number is the list's of the page that is gone: nothing answers to it there.
        if (way !== "ref") expect(said(1)).toContain("other.test");
        expect(await pressed()).toEqual([]);
      });

      it.each(["text", "selector", "key"])("and so it is where nothing but its name says that it pays (%s)", async (way) => {
        const body = `${way === "selector" ? `<iframe allow="payment" srcdoc="x" style="width:300px;height:60px"></iframe>` : ""}<button id="go">Buy now</button>`;
        await show(body);
        const args = await argsFor(way, "Buy now");
        answers([true, goesTo(`<button id="go">Buy now</button>`, "https://other.test/step")], [false]);
        await run(args);
        expect(seam.asked).toHaveLength(2);
        expect(said(1)).toContain("other.test");
        expect(await pressed()).toEqual([]);
      });

      it("the same button of another product on the site is one too, and a place in the same page is not", async () => {
        await show(BUY, "https://shop.test/item?id=1");
        answers([true, goesTo(BUY, "https://shop.test/item?id=2")], [false]);
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(2);
        expect(await pressed()).toEqual([]);
        startSession(make);
        await show(BUY, "https://shop.test/item?id=1");
        answers([true, inPage(`location.hash = "reviews"`)]);
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(1);
        expect(await pressed()).toEqual(["go"]);
      });

      it("a yes to a press found at the page is for that page too", async () => {
        const body = `${CARD}<button id="go">Weiter</button>`;
        await show(body);
        answers([true, goesTo(body, "https://other.test/step")], [false]);
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(2);
        expect(await pressed()).toEqual([]);
      });
    });

    describe("by a personal agent", () => {
      let dir = "";
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "lax-yes-covers-"));
        const bindings = createAgentBindingStore(join(dir, "bindings.json"));
        bindings.set(session, "tpl-rita");
        _setAgentBindingsForTest(bindings);
        setBoundAgentSource({
          toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => undefined, label: () => undefined,
          freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }), browser: () => ({ own: true, blockedSites: [] }), readOnlyTrusted: () => false,
        });
      });
      afterEach(() => { _setAgentBindingsForTest(null); setBoundAgentSource(null); rmSync(dir, { recursive: true, force: true }); });

      it.each(["text", "act", "selector", "key"])("Send on another page than the card's stops (%s)", async (way) => {
        const body = `<button id="go">Send</button>`;
        await show(body, "https://mail.test/bob");
        const args = await argsFor(way, "Send");
        answers([true, goesTo(body, "https://mail.test/everyone")]);
        const result = await run(args);
        expect(cards()).toEqual(["agent_commit"]);
        expect(String(result.content)).toContain("moved to another page");
        expect(await pressed()).toEqual([]);
      });

      describe("from the inbox", () => {
        const inbox = { _callContext: "cron", _toolCallId: "tc-1" };
        const yes = { ...inbox, _userGrant: ownerYes([{ kind: "profile", risk: "external-comms" }]) };
        const becomes = (name: string) => page.evaluate((text) => { document.querySelector("#go")!.textContent = text; }, name);

        it.each(["ref", "selector", "key"])("a yes to one button is not one to what it reads by then (%s)", async (way) => {
          await show(`<button id="go">Send to Bob</button>`);
          const args = await argsFor(way, "Send to Bob");
          expect(String((await run({ ...args, ...inbox })).metadata?.needsUser)).toContain("Send to Bob");
          await becomes("Send to all 4000 customers");
          const again = await run({ ...args, ...yes });
          expect(await pressed()).toEqual([]);
          // A number is for the control as it was called: nothing answers to it now.
          if (way === "ref") return expect(again.isError).toBe(true);
          expect(String(again.metadata?.needsUser)).toContain("Send to all 4000 customers");
          await run({ ...args, ...yes });
          expect(await pressed()).toEqual(["go"]);
        });

        it("nor, by number, to a name that differs only past where the list cuts it", async () => {
          const start = "Send the message you wrote about the winter order for the shop in Oslo that was sent twice to ";
          await show(`<button id="go">${start}Bob</button>`);
          const args = await argsFor("ref", start.slice(0, 60));
          await run({ ...args, ...inbox });
          await becomes(`${start}all 4000 customers`);
          await run({ ...args, ...yes });
          expect(await pressed()).toEqual([]);
        });

        it("nor, by number, to the same button on another page of the site", async () => {
          const body = `<button id="go">Send</button>`;
          await show(body, "https://mail.test/bob");
          const args = await argsFor("ref", "Send");
          await run({ ...args, ...inbox });
          await show(body, "https://mail.test/everyone");
          await run({ ...args, ...yes });
          expect(await pressed()).toEqual([]);
        });

        it("nor to the same button on another page", async () => {
          const body = `<button id="go">Send</button>`;
          await show(body, "https://mail.test/bob");
          await run({ action: "click", selector: "#go", ...inbox });
          await show(body, "https://mail.test/everyone");
          expect((await run({ action: "click", selector: "#go", ...yes })).metadata?.needsUser).toBeTruthy();
          expect(await pressed()).toEqual([]);
        });

        it("nor, on a bank's page, to another payment than the item named", async () => {
          const body = (sum: string) => `<p>Total: ${sum}</p><input id="f" aria-label="Note">`;
          const fill = { action: "fill", selector: "#f", value: "x", ...inbox }, money = { _userGrant: ownerYes([{ kind: "money", risk: "money" }]) };
          await show(body("$9.00"), BANK);
          expect(String((await run(fill)).metadata?.needsUser)).toContain("$9.00");
          await show(body("$900.00"), BANK);
          expect(String((await run({ ...fill, ...money })).metadata?.needsUser)).toContain("$900.00");
          expect((await run({ ...fill, ...money })).isError).toBeFalsy();
        });
      });

      describe("a yes given before the button was there", () => {
        it.each([["Delete everything", false], ["Buy now", false], ["More", true]])("judges what came as if first seen: %s", async (name, goes) => {
          await show("<p>Loading</p>");
          answers([true, inPage(`document.body.insertAdjacentHTML("beforeend", '<button class="send" id="b">${name}</button>')`)]);
          const result = await run({ action: "click", selector: ".send" });
          expect(cards()).toEqual(["agent_commit"]);
          expect(result.isError ?? false, String(result.content)).toBe(!goes);
          expect(await pressed()).toEqual(goes ? ["b"] : []);
        });

        it("and a key's yes is to the button that has the focus, and not to another that gets it", async () => {
          await show(`<button id="other">Send</button><button id="go">Delete everything</button>`);
          await page.focus("#go");
          answers([true]);
          await run({ action: "press", key: "Enter" });
          expect(cards()).toEqual(["agent_commit"]);
          expect(said()).toContain('"Delete everything"');
          expect(await pressed()).toEqual(["go"]);
          await show(`<button id="other">Delete everything</button><button id="go">Send</button>`);
          await page.focus("#go");
          answers([true, inPage(`document.querySelector("#other").focus()`)]);
          const result = await run({ action: "press", key: "Enter" });
          expect(cards()).toEqual(["agent_commit", "agent_commit"]);
          expect(result.content).toContain("Nothing was pressed");
          expect(await pressed()).toEqual([]);
        });
        it("while in the message it presses as before", async () => {
          await show(`<textarea id="t"></textarea><button>Send</button>`);
          await page.focus("#t");
          answers([true]);
          expect((await run({ action: "press", key: "Enter" })).isError).toBeFalsy();
        });
      });

      describe("a key on a bank's page is one card about the money", () => {
        it.each([
          ["on the button", `<button id="go">Pay now</button>`, "#go", "Pay now", ["go"]],
          ["in the field of its form", `<form><input id="f" aria-label="Note"><button id="go">Pay now</button></form>`, "#f", "Pay now", ["go", "submitted"]],
          ["with nothing in focus", `<button id="go">Pay now</button>`, "", "(no name)", []],
          ["on another button", `<button>Pay now</button><button id="go">Next</button>`, "#go", "Next", ["go"]],
        ])("%s", async (_what, body, focus, label, went) => {
          for (const key of ["Enter", ...(focus === "#go" ? ["Space"] : [])]) {
            startSession(make);
            const bindings = createAgentBindingStore(join(dir, `${key}.json`));
            bindings.set(session, "tpl-rita");
            _setAgentBindingsForTest(bindings);
            await show(`<p>Total: $98.10</p>${body}`, BANK);
            if (focus) await page.focus(focus);
            answers([true]);
            await run({ action: "press", key });
            expect(labels(), key).toEqual([label]);
            expect(said()).toContain('Amount: "$98.10"');
            expect(await pressed(), key).toEqual(went);
          }
        });
        it("and a key that presses nothing is one card as before", async () => {
          await show(`<input id="f" aria-label="Note"><button>Pay now</button>`, BANK);
          await page.focus("#f");
          answers([true]);
          await run({ action: "press", key: "x" });
          expect(cards()).toEqual(["sensitive_page_action"]);
        });
      });

      describe("the payment on the card", () => {
        const PAGE = (extra = "") => `<p id="sum">Total: $9.00</p><p id="to">Payee: Acme Ltd</p><p id="for">Invoice number: 1042</p><button id="go">Pay now</button>${extra}`;
        const asMouseComes = (script: string) => `<script>go.addEventListener("mousemove", () => { ${script} }, { once: true })</script>`;
        it.each([
          ["amount", `sum.textContent = "Total: $900.00"`, "$900.00"], ["payee", `document.querySelector("#to").textContent = "Payee: Mallory"`, "Mallory"],
          ["purpose", `document.querySelector("#for").textContent = "Invoice number: 9999"`, "9999"],
        ])("another %s as the mouse comes near is a new card", async (_what, script, shows) => {
          for (const way of ["ref", "text", "selector"]) {
            seam.asked.length = 0;
            await show(PAGE(asMouseComes(script)));
            answers([true], [false]);
            await run(await argsFor(way, "Pay now"));
            expect(seam.asked.length, way).toBe(2);
            expect(said(1)).toContain(shows);
            expect(await pressed(), way).toEqual([]);
          }
        });

        it("the yes to the new amount presses, once", async () => {
          await show(PAGE(asMouseComes(`sum.textContent = "Total: $900.00"`)));
          answers([true], [true]);
          await run({ action: "click", selector: "#go" });
          expect(seam.asked).toHaveLength(2);
          expect(await pressed()).toEqual(["go"]);
        });

        it("on a bank's page, by a key and in a frame of the same site too", async () => {
          await show(PAGE(), BANK);
          await page.focus("#go");
          answers([true, inPage(`sum.textContent = "Total: $900.00"`)], [false]);
          await run({ action: "press", key: "Enter" });
          expect(said(1)).toContain("$900.00");
          expect(await pressed()).toEqual([]);
          startSession(make);
          const bindings = createAgentBindingStore(join(dir, "frame.json"));
          bindings.set(session, "tpl-rita");
          _setAgentBindingsForTest(bindings);
          frames.set("https://shop.test/in", `<body style="margin:0"><button id="in" style="width:200px;height:60px">Pay now</button><script>document.querySelector("button").addEventListener("mousemove", () => { parent.document.querySelector("#sum").textContent = "Total: $900.00"; }, { once: true })</script>`);
          await show(`<p id="sum">Total: $9.00</p><iframe id="fr" src="https://shop.test/in" style="width:300px;height:80px"></iframe>`);
          answers([true], [false]);
          await run({ action: "click", ref: await refOf("Pay now") });
          expect(seam.asked).toHaveLength(2);
          expect(said(1)).toContain("$900.00");
        });

        it("a title that blinks, or a price that is not the payment's, is no other payment", async () => {
          await show(PAGE(`<p id="ad">Shoes $20.00</p>${asMouseComes(`document.title = "(1) new"; ad.textContent = "Shoes $25.00"`)}`));
          answers([true]);
          await run({ action: "click", selector: "#go" });
          expect(seam.asked).toHaveLength(1);
          expect(await pressed()).toEqual(["go"]);
        });
      });
    });
  });
});

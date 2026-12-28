// Every press the browser tool makes is judged on what it lands on, at the
// moment it lands, and one that can pay waits for the owner. Each case here
// drives the tool itself against real pages in a real headless Chromium, once
// through each backend: external Chrome (Playwright), and the in-app view with
// the desktop bridge played by the same Chromium.
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({
  manager: null as unknown,
  page: null as unknown,
  asked: [] as Array<Record<string, unknown>>,
  answer: (async () => true) as () => Promise<boolean>,
}));

vi.mock("../src/approval-manager.js", () => ({
  getApprovalManager: () => ({
    requestApprovalDetailed: async (card: Record<string, unknown>) => { seam.asked.push(card); return { approved: await seam.answer() }; },
  }),
}));
vi.mock("../src/browser/index.js", async (original) => ({
  ...await original<typeof import("../src/browser/index.js")>(),
  getBrowserManager: () => seam.manager,
  withBrowserLock: (_session: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("../src/browser/bridge-client.js", async (original) => {
  const page = () => seam.page as Page;
  return {
    ...await original<typeof import("../src/browser/bridge-client.js")>(),
    browserLifecycle: async () => ({ ping: { ok: true, url: page().url(), title: await page().title(), userActive: false } }),
    browserExec: async (_view: string, script: string) => page().evaluate(script),
    browserInput: async (_view: string, e: { type: string; x?: number; y?: number; keyCode?: string; modifiers?: string[] }) => {
      const { mouse, keyboard } = page();
      if (e.type === "mouseMove") await mouse.move(e.x!, e.y!);
      else if (e.type === "mouseDown") await mouse.down();
      else if (e.type === "mouseUp") await mouse.up();
      // Playwright's key press makes the character itself; Electron's needs the char event.
      else if (e.type === "keyDown") await keyboard.down(e.modifiers?.includes("control") && e.keyCode === "a" ? "Control+a" : e.keyCode!).catch(() => undefined);
      else if (e.type === "keyUp") await keyboard.up(e.keyCode!).catch(() => undefined);
      else if (e.keyCode && e.keyCode.length === 1 && e.keyCode !== "\r" && e.keyCode !== " ") await keyboard.insertText(e.keyCode);
      return {};
    },
  };
});

import { createBrowserTools } from "../src/tools/browser-tools/index.js";
import { PAGE_WRITE_ACTIONS } from "../src/tools/browser-tools/action-tables.js";
import { _resetMoneyPressGateForTest } from "../src/tools/browser-tools/money-press-gate.js";
import { _resetPurchaseGuardForTest } from "../src/tools/browser-tools/purchase-guard.js";
import { _resetPressGuardForTest, withPressGuard } from "../src/browser/press-guard.js";
import { BrowserManager } from "../src/browser/manager.js";
import { ElectronInAppBackend } from "../src/browser/in-app-backend.js";
import { installDialogHandler, pendingDialogs } from "../src/browser/dialog-handler.js";
import type { BrowserBackend } from "../src/browser/backend.js";
import { ownerYes } from "../src/tool-execution/owner-yes.test-helper.js";
import { resetProgress } from "../src/browser/progress-tracker.js";
import { clearSessionProfile, setSessionProfile } from "../src/autonomy/profile-store.js";

const browser: Browser | null = await import("playwright").then(({ chromium }) =>
  chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: "chrome" }))).catch(() => null);
afterAll(() => browser?.close());

const SHOP = "https://shop.test/step";
const PRESSED = `<script>window.pressed = [];
  addEventListener("click", (e) => { const b = e.composedPath().find((n) => n.matches && n.matches("button,[role],input[type=submit],a,.gpay-button")); if (b) pressed.push(b.id || b.textContent.trim()); }, true);
  addEventListener("submit", (e) => { e.preventDefault(); pressed.push("submitted"); }, true);</script>`;
const frame = (src: string, css = "width:300px;height:60px") => `<iframe src="${src}" style="${css}"></iframe>`;
const CARD = `<input autocomplete="section-a billing cc-number" aria-label="Kartennummer">`;
const STRIPE_CARD = frame("https://js.stripe.com/v3/elements-inner-card-1a2b.html");
const PAYPAL_BUTTONS = frame("https://www.paypal.com/smart/buttons?x=1");

/** The page now showing, by host; frames load a bare document. */
let html = "";
let page: Page;

class ChromeOnPage extends BrowserManager {
  override async getPage(): Promise<Page> { return page; }
  override getCurrentUrl(): string { return page.url(); }
}

const BACKENDS: Array<[string, (session: string) => BrowserBackend]> = [
  ["external Chrome", (session) => new ChromeOnPage(session) as unknown as BrowserBackend],
  ["in-app view", (session) => new ElectronInAppBackend(session, `view-${session}-main`)],
];

let session = "";
let turn = 0;
const run = (args: Record<string, unknown>) => createBrowserTools(() => session)[0].execute({ _sessionId: session, _onEvent: () => {}, _callContext: "local", ...args });
const pressed = () => page.evaluate("window.pressed") as Promise<string[]>;
const labels = () => seam.asked.map((card) => (card.args as { button?: string }).button);

async function show(body: string, url = SHOP): Promise<void> {
  html = `<!doctype html><title>Step</title><body>${PRESSED}${body}</body>`;
  await page.goto(url);
  // As after a navigate of the tool's own: the backend knows where it is.
  await (seam.manager as BrowserBackend).snapshot();
}
async function refOf(name: string): Promise<number> {
  const ref = (await (seam.manager as BrowserBackend).observe()).currentRefs.find((r) => r.name.includes(name));
  if (!ref) throw new Error(`no ref named ${name}`);
  return ref.id;
}

describe.skipIf(!browser)("a press that can pay waits for the owner", () => {
  beforeAll(async () => {
    page = await browser!.newPage();
    page.setDefaultTimeout(5_000);
    seam.page = page;
    installDialogHandler(page);
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: route.request().frame() === page.mainFrame() ? html : "<p>frame</p>" }));
  });

  describe.each(BACKENDS)("%s", (_name, make) => {
    beforeEach(() => {
      session = `money-press-${++turn}`;
      seam.manager = make(session);
      seam.asked.length = 0;
      seam.answer = async () => false;
      _resetPressGuardForTest(); _resetMoneyPressGateForTest(); _resetPurchaseGuardForTest();
      resetProgress(session);
    });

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
      it("typing, choosing, ticking, opening and following a link", async () => {
        await show(`<form>${CARD}<select aria-label="Land"><option>SE</option><option>NO</option></select><label><input type="checkbox" id="same">Same address</label>
          <textarea aria-label="Note"></textarea></form><details><summary>More</summary>text</details><a href="/terms">Terms</a>`);
        for (const args of [
          { action: "fill", ref: await refOf("Kartennummer"), value: "4242" },
          { action: "select", ref: await refOf("Land"), value: "NO" },
          { action: "click", selector: "#same" },
          { action: "click", selector: "summary" },
          { action: "press", key: "Tab" },
          { action: "click", ref: await refOf("Terms") },
        ]) {
          const result = await run(args);
          expect(result.isError, `${JSON.stringify(args)}: ${result.content}`).toBeFalsy();
        }
        expect(seam.asked).toEqual([]);
        expect(page.url()).toBe("https://shop.test/terms");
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
      it("the owner's own app under development, card form and all", async () => {
        await show(`${CARD}<button>Zrbflx</button>`, "http://localhost:5173/checkout");
        await run({ action: "click", ref: await refOf("Zrbflx") });
        expect(seam.asked).toEqual([]);
        expect(await pressed()).toEqual(["Zrbflx"]);
      });
    });

    describe("a page that won't say, or changes", () => {
      const BREAK = "Element.prototype.closest = () => { throw new Error('no') }";
      it("unreadable on what was a payment page asks; on any other page it does not", async () => {
        await show(`${CARD}<input type="checkbox" id="c"><button id="go">Zrbflx</button>`);
        await run({ action: "click", selector: "#c" });
        expect(seam.asked).toEqual([]);
        await page.evaluate(BREAK);
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(1);
        expect(String(seam.asked[0].context)).toContain("could not be read");
        await show(`<button id="go">Next</button>`, "https://shop.test/other");
        await page.evaluate(BREAK);
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(1);
      });
      it("a page that took a card keeps asking when it stops showing the field, and the next page does not", async () => {
        await show(`${CARD}<input type="checkbox" id="c"><button id="go">Zrbflx</button>`);
        await run({ action: "click", selector: "#c" });
        await page.evaluate("document.querySelector('[autocomplete]').remove()");
        await run({ action: "click", selector: "#go" });
        expect(labels()).toEqual(["Zrbflx"]);
        await show(`<button id="go">Zrbflx</button>`, "https://shop.test/thanks");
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

  // Through the backend: the tool looks for a CAPTCHA first, and a page with a
  // dialog open can't be read (external Chrome; the in-app view hands its
  // dialogs to the person).
  it("OK on a payment page's own confirm box waits, and on another page's does not", async () => {
    session = "money-press-dialog";
    const chrome = BACKENDS[0][1](session);
    seam.manager = chrome;
    seam.asked.length = 0;
    const accept = () => withPressGuard({ sessionId: session, pageUrl: () => page.url(), cleared: () => false }, () => chrome.dialogAccept());
    const opens = async (message: string) => {
      void page.evaluate(`setTimeout(() => { window.said = confirm(${JSON.stringify(message)}) })`).catch(() => undefined);
      await vi.waitFor(() => { expect(pendingDialogs(page)).toHaveLength(1); });
    };
    await show(`${CARD}<input type="checkbox" id="c">`);
    await run({ action: "click", selector: "#c" });
    await opens("Charge 900?");
    expect((await accept()).stopped).toMatchObject({ label: 'OK to "Charge 900?"', why: "the page takes card details" });
    await chrome.dialogDismiss();
    expect(await page.evaluate("window.said")).toBe(false);
    await show("<p>list</p>", "https://shop.test/list");
    await opens("Leave?");
    expect((await accept()).stopped).toBeUndefined();
    expect(await page.evaluate("window.said")).toBe(true);
  });
});

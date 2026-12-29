// @vitest-environment happy-dom
/**
 * What a control is called, by everything that goes by it: which control a yes, a
 * number or the agent's words are for, and which button is asked about. Through the
 * browser tool, on both backends (helpers/fake-press-page.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/browser/stability.js", async () => (await import("./helpers/fake-press-page.js")).stability());
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/fake-press-page.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/fake-press-page.js")).isolatedRead(original));
vi.mock("../src/browser/index.js", async () => (await import("./helpers/fake-press-page.js")).backends());
vi.mock("../src/approval-manager.js", async () => (await import("./helpers/fake-press-page.js")).approvals());

import type { BrowserBackend } from "../src/browser/backend.js";
import { mayTick, sameButMarked } from "../src/browser/name-marks.js";
import { _resetPressGuardForTest } from "../src/browser/press-guard.js";
import { AGENT_CHAT, bindTestAgent } from "../src/tools/browser-tools/agent-binding.test-helper.js";
import { createBrowserTools } from "../src/tools/browser-tools/index.js";
import { _resetMoneyPressGateForTest } from "../src/tools/browser-tools/money-press-gate.js";
import { _resetPurchaseGuardForTest } from "../src/tools/browser-tools/purchase-guard.js";
import { fake, FAKE_BROWSERS, layOut, URL_NOW } from "./helpers/fake-press-page.js";

type Args = Record<string, unknown>;
const run = async (args: Args, sessionId = "chat-main") => { const { content, isError } = await createBrowserTools(() => sessionId)[0].execute({ ...args, _sessionId: sessionId, _onEvent: () => {} }); return { said: String(content), failed: isError === true, pressed: fake.pressed }; };
const click = (selector: string): Args => ({ action: "click", selector });
const text = (words: string): Args => ({ action: "click_text", text: words });
const set = (html: string) => { document.body.innerHTML = html; };
const cards = () => fake.cards.map((card) => card.toolName.replace("browser.", ""));
const refs = async () => (await (fake.manager as BrowserBackend).observe()).currentRefs;
const yesOnce = (meanwhile: () => void = () => {}) => { fake.answer = async (nth) => { if (nth === 1) meanwhile(); return nth === 1; }; };

let release: () => void;
beforeEach(() => { layOut(); _resetPressGuardForTest(); _resetPurchaseGuardForTest(); _resetMoneyPressGateForTest(); release = bindTestAgent({ freed: [], trusted: false }); });
afterEach(() => release());

describe("another name", () => {
  it.each([["Zoom +", "Zoom -"], ["A+", "A-"], ["C++", "C"], ["Pay $5", "Pay €5"], ["Delete (2)", "Delete (4000)"], ["Send (1)", "Send (2)"], ["Page ←", "Page →"], ["Save", "Save as draft"]])("%j is not %j", (was, now) => {
    expect([sameButMarked(was, now), sameButMarked(now, was)]).toEqual([false, false]);
  });
  it.each([["Inbox", "● Inbox (1)"], ["Save", "Save *"], ["Cart (2)", "Cart (3)"], ["More", "More…"], ["Next", "Next →"], ["Menu", "\uE5D2 Menu"]])("%j is still %j", (was, now) => {
    expect(sameButMarked(was, now)).toBe(true);
  });
  it.each([["Resend in 59s", "Resend in 58s", true], ["Wait 0:59", "Wait 0:58", true], ["Skip (5)", "Skip (4)", true], ["Try in 59 sec", "Try in 58 sec", true], ["Open invoice 12", "Open invoice 13", false], ["Delete row 1", "Delete row 2", false], ["Buy now 59s", "Buy now 58s", false], ["Send (5)", "Send (4)", false]])("%j to %j may be a clock: %j", (was, now, may) => {
    expect(mayTick(was, now)).toBe(may);
  });
});

describe.each(Object.keys(FAKE_BROWSERS))("in %s", (browser) => {
  beforeEach(async () => { fake.manager = await FAKE_BROWSERS[browser](); });

  it.each([["Delete row 1", AGENT_CHAT], ["Buy now: ticket 1", "chat-main"]])("a yes to %j presses no other number, however it goes on", async (name, session) => {
    set(`<button id="go">${name}</button>`);
    let n = 1;
    yesOnce(() => { document.querySelector("#go")!.textContent = name.replace("1", "2"); });
    const timer = setInterval(() => { if (fake.cards.length > 0) document.querySelector("#go")!.textContent = name.replace("1", String(++n + 1)); }, 300);
    try { await run(click("#go"), session); } finally { clearInterval(timer); }
    expect(fake.pressed).toEqual([]);
  });

  describe("a personal agent's key on a button", () => {
    it.each(["Enter", "Shift+Enter", " ", "Space", "Control+Enter"].flatMap((key) => ["Send", "Delete"].map((name) => [key, name])))("%j on %s is one card, and the yes presses it", async (key, name) => {
      set(`<button>Reply</button><button id="go">${name}</button>`);
      document.querySelector<HTMLElement>("#go")!.focus();
      yesOnce();
      await run({ action: "press", key }, AGENT_CHAT);
      expect(cards()).toEqual(["agent_commit"]);
      expect(fake.cards[0].context).toContain(`"${name}"`);
      expect(fake.pressed).toEqual(["go"]);
    });
    it("in a message, a new line and a space are not", async () => {
      set(`<button>Send</button><textarea id="t"></textarea>`);
      for (const key of ["Shift+Enter", " "]) {
        document.querySelector<HTMLElement>("#t")!.focus();
        await run({ action: "press", key }, AGENT_CHAT);
      }
      expect(cards()).toEqual([]);
    });
  });

  describe("a button is asked about by all it is called", () => {
    const LABEL = (name: string) => `<label id="go" for="b">Continue</label><button id="b">${name}</button>`;
    const ANNOUNCED = (name: string) => `<button id="go" aria-label="Continue">${name}</button>`;
    const SHOWN = (name: string) => `<button id="go" aria-label="${name}">Continue</button>`;
    it.each([["through its label", LABEL], ["announced otherwise", ANNOUNCED], ["shown otherwise", SHOWN]])("%s", async (_how, html) => {
      fake.answer = async () => false;
      for (const args of [click("#go"), text("Continue"), ...(html === LABEL ? [] : [{ action: "click", ref: 0 }])]) {
        set(html("Buy now"));
        fake.cards = [];
        await run(args.ref === undefined ? args : { ...args, ref: (await refs())[0].id });
        expect(cards(), JSON.stringify(args)).toEqual(["place_order"]);
        expect(fake.cards[0].context).toContain('"Buy now"');
        set(html("Delete"));
        fake.cards = [];
        await run(args.ref === undefined ? args : { ...args, ref: (await refs())[0].id }, AGENT_CHAT);
        expect(cards(), JSON.stringify(args)).toEqual(["agent_commit"]);
      }
      expect(fake.pressed).toEqual([]);
    });
    it("and what it shows is part of the yes", async () => {
      set(`<button id="go" aria-label="Buy now">Buy now for $9</button>`);
      yesOnce(() => { document.querySelector("#go")!.textContent = "Order for $900"; });
      await run(click("#go"));
      expect(fake.cards).toHaveLength(2);
      expect(fake.pressed).toEqual([]);
    });
  });

  describe("of two buttons with one name", () => {
    const rows = (name: string, ...of: string[]) => `<ul>${of.map((row, i) => `<li>${row} <button data-n="${i}">${name}</button></li>`).join("")}</ul>`;
    it.each([["12 people viewing", "13 people viewing"], ["3 left", "2 left"], ["2 min ago", "3 min ago"]])("a row that goes from %j to %j costs no second card", async (was, now) => {
      set(rows("Buy now", `Lamp ${was}`, "Chair 1"));
      yesOnce(() => set(rows("Buy now", `Lamp ${now}`, "Chair 1")));
      await run(click("button"));
      expect(cards()).toEqual(["place_order"]);
      expect(fake.pressed).toHaveLength(1);
    });
    it.each([["Order 1001 $9.00", "Order 2001 $900.00"], ["Order 1001", "Order 1002"], ["Order of 12 May", "Order of 13 May"], ["Lamp $9.00, 3 left", "Lamp $90.00, 3 left"], ["Ticket 12", "Ticket 13"]])("a yes in the row %j is not one in %j", async (was, now) => {
      for (const [name, session] of [["Buy now", "chat-main"], ["Delete", AGENT_CHAT]] as const) {
        Object.assign(fake, { cards: [], pressed: [] });
        set(rows(name, was, "Chair"));
        yesOnce(() => set(rows(name, now, "Chair")));
        await run(click("button"), session);
        expect(fake.pressed, name).toEqual([]);
      }
    });
    it("a sum far down a long row is part of it", async () => {
      const long = (sum: string) => `${"Everything that was ordered for the winter. ".repeat(4)}${sum}`;
      set(rows("Buy now", long("$9.00"), "Chair"));
      yesOnce(() => set(rows("Buy now", long("$900.00"), "Chair")));
      await run(click("button"));
      expect(fake.pressed).toEqual([]);
    });
    it.each([["changed places", ["Invoice 13", "Invoice 12"]], ["one is gone", ["Invoice 13"]], ["one came first", ["Invoice 11", "Invoice 12", "Invoice 13"]]])("rows that differ by a number are two rows: %s", async (_what, after) => {
      set(rows("Delete", "Invoice 12", "Invoice 13"));
      yesOnce(() => set(rows("Delete", ...after)));
      await run(click("button"), AGENT_CHAT);
      expect(fake.pressed).toEqual([]);
    });
  });

  describe("words press", () => {
    it.each([
      ["a tile by its title", `<a href="#x" id="go"><h3>Winter shoes</h3><p>Warm and dry</p></a>`, "Winter shoes"],
      ["a link beside its count", `<a href="#x" id="go">Inbox <span>3</span></a>`, "Inbox"],
      ["a button beside its key", `<button id="go">Search <kbd>Ctrl K</kbd></button>`, "Search"],
      ["a control of two lines", `<button id="go">Export<br>as a file</button>`, "Export"],
      ["the one called so, before one that has them", `<button>Search history</button><button id="go">Search <kbd>Ctrl K</kbd></button>`, "Search"],
    ])("%s", async (_what, html, words) => {
      set(html);
      const { pressed, said } = await run(text(words));
      expect(pressed, said).toEqual(["go"]);
    });
    it.each([
      ["a word of a name", `<button>Delete all</button>`, "Delete"], ["a word of it in bold", `<button><b>Save</b> as draft</button>`, "Save"],
      ["a line of a button that commits to something", `<button><div>Delete</div><div>all 40 messages</div></button>`, "Delete"], ["a count that is agreed to", `<button>Send <span>40</span></button>`, "Send"],
    ])("nothing by %s", async (_what, html, words) => {
      set(html);
      const { pressed, failed } = await run(text(words));
      expect([pressed, failed]).toEqual([[], true]);
    });
  });

  describe("the answer names what is there so that it can be pressed", () => {
    const LONG = `Show ${"every part of the winter order ".repeat(6)}`.trim();
    it.each([["a long name", `<button id="go">${LONG}</button>`, "Show every"], ["signs the list writes otherwise", `<button id="go">Show a &lt;b&gt; tag</button>`, "Show a"], ["a name only announced", `<button id="go" aria-label="Open the main menu">M</button>`, "Open the main"]])("by its number and as it is listed: %s", async (_what, html, words) => {
      set(html);
      const [ref] = await refs();
      const shown = /<button[^>]*>(.*)<\/button>/.exec(await (fake.manager as BrowserBackend).snapshot())?.[1] ?? "";
      const { said, pressed } = await run(text(words));
      expect(pressed).toEqual([]);
      if (!said.includes("no clickable element")) expect(said).toContain(`[${ref.id}] "`);
      expect((await run(text(shown || ref.name.slice(0, 80).replace(/</g, "(").replace(/>/g, ")")))).pressed).toEqual(["go"]);
    });
  });

  describe("words longer than the list shows", () => {
    const START = "Send the message about the winter order for the shop in Oslo that was sent twice to ";
    it("are never cut: they press nothing for another that begins alike", async () => {
      for (const words of [`${START}Bob`, `${START}Bob and Ann`]) {
        set(`<button>${START}all 4000 customers</button>`);
        const { pressed, failed } = await run(text(words));
        expect([pressed, failed]).toEqual([[], true]);
      }
      set(`<button>${START}all 4000 customers</button><button id="go">${START}Bob</button>`);
      expect((await run(text(`${START}Bob`))).pressed).toEqual(["go"]);
    });
    it("as the list shows them press the one that begins so, and nothing where two do", async () => {
      const shown = START.slice(0, 80);
      set(`<button>${START}Bob</button><button>${START}all 4000 customers</button>`);
      expect((await run(text(shown))).pressed).toEqual([]);
      set(`<button id="go">${START}Bob</button><button>Cancel</button>`);
      expect((await run(text(shown))).pressed).toEqual(["go"]);
    });
  });

  it("an instruction goes by the names of this page, not of the one before", async () => {
    set("<button>Save</button>");
    await refs();
    URL_NOW.is = "https://shop.example/b";
    set(`<button id="go">Save changes</button>`);
    expect((await run({ action: "act", text: "click save" })).pressed).toEqual(["go"]);
  });
});

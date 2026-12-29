// @vitest-environment happy-dom
/**
 * A control the agent was shown is pressed or nothing is: with "Save" gone, "Save
 * as draft" is not pressed for it, by its number, by its words or by an
 * instruction. Words the agent was never shown as a name may find a longer one,
 * when that is the only one there. Through the browser tool, on both backends
 * (helpers/fake-press-page.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/browser/stability.js", async () => (await import("./helpers/fake-press-page.js")).stability());
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/fake-press-page.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/fake-press-page.js")).isolatedRead(original));
vi.mock("../src/browser/index.js", async () => (await import("./helpers/fake-press-page.js")).backends());
vi.mock("../src/approval-manager.js", async () => (await import("./helpers/fake-press-page.js")).approvals());

import type { BrowserBackend } from "../src/browser/backend.js";
import { _resetPressGuardForTest } from "../src/browser/press-guard.js";
import { createBrowserTools } from "../src/tools/browser-tools/index.js";
import { _resetPurchaseGuardForTest } from "../src/tools/browser-tools/purchase-guard.js";
import { fake, FAKE_BROWSERS, layOut } from "./helpers/fake-press-page.js";

type Args = Record<string, unknown>;
const run = async (args: Args) => { const { content, isError } = await createBrowserTools(() => "chat-main")[0].execute({ ...args, _sessionId: "chat-main", _onEvent: () => {} }); return { said: String(content), failed: isError === true, pressed: fake.pressed }; };
const list = async () => (await (fake.manager as BrowserBackend).observe()).currentRefs;
/** By its number, with the page as it is after the agent's last look at the list. */
const byNumber = async (ref: number) => { const { ok, text: said } = await (fake.manager as BrowserBackend).clickByRef(ref); return { said, failed: !ok, pressed: fake.pressed }; };
const numberOf = async (name: string) => (await list()).find((r) => r.name === name)!.id;
const buttons = (...names: string[]) => names.map((name) => `<p><button>${name}</button></p>`).join("");
/** One button under an id of its own, which is the page's word that it is the same one. */
const known = (name: string) => `<p><button id="c">${name}</button></p>`;
/** Another part of the page: no control is where one was. */
const moved = (...names: string[]) => `<section><h1>x</h1>${buttons(...names)}</section>`;
const set = (html: string) => { document.body.innerHTML = html; };
const text = (words: string): Args => ({ action: "click_text", text: words });
const act = (words: string): Args => ({ action: "act", text: `click ${words}` });

beforeEach(() => { layOut(); _resetPressGuardForTest(); _resetPurchaseGuardForTest(); });

describe.each(Object.keys(FAKE_BROWSERS))("in %s", (browser) => {
  beforeEach(async () => { fake.manager = await FAKE_BROWSERS[browser](); });

  describe("a control the agent was given a number for", () => {
    it.each([
      ["a longer name, where it stood", buttons("Save as draft")], ["a longer name elsewhere", moved("Save as draft")], ["a longer name in brackets", moved("Save (as draft)")],
      ["another name where it stood", buttons("Discard")], ["a longer name under its id", known("Save as draft")], ["another name under its id", known("Discard")], ["the end of a longer name", buttons("Do not Save")],
    ])("is not made up for with %s", async (_what, after) => {
      set(after.includes('id="c"') ? known("Save") : buttons("Save"));
      const ref = await numberOf("Save");
      set(after);
      expect(await byNumber(ref)).toMatchObject({ failed: true, pressed: [] });
    });
    it("nor with the next of a list under the same id or address", async () => {
      for (const id of ["", ' id="buy-0"']) {
        set(`<ul><li><button${id}>Open Alpha</button></li></ul>`);
        const ref = await numberOf("Open Alpha");
        set(`<ul><li><button${id}>Open Gamma</button></li></ul>`);
        expect(await byNumber(ref)).toMatchObject({ failed: true, pressed: [] });
      }
    });
    it.each([["Cart (2)", "Cart (3)"], ["Inbox", "● Inbox (1)"]])("is still pressed when %j has become %j", async (was, now) => {
      set(known(was));
      const ref = await numberOf(was);
      set(known(now));
      const { pressed, said } = await byNumber(ref);
      expect(pressed).toEqual(["c"]);
      expect(said).toContain(`it is now called "${now}"`);
    });
    it.each([["Delay", "Delete"], ["Open Chair", "Open Chain"], ["Invoice 12", "Invoice 13"], ["Save", "Saving"], ["Post", "Postpone"], ["Send to 2 people", "Send to 4000 people"]])("and %j is not taken for %j", async (was, now) => {
      set(known(was));
      const ref = await numberOf(was);
      set(known(now));
      expect((await byNumber(ref)).pressed).toEqual([]);
    });
  });

  describe.each([["its words", text], ["an instruction", act]])("a name the agent was shown, by %s", (_way, args) => {
    it("presses nothing once it is gone, and says what is there", async () => {
      set(buttons("Save", "Cancel"));
      await list();
      set(moved("Save as draft", "Cancel"));
      const { pressed, failed, said } = await run(args("Save"));
      expect([pressed, failed]).toEqual([[], true]);
      expect(said).toContain('"Save as draft"');
      expect(said).toContain("press it by its whole name");
      expect((await run(args("Save as draft"))).pressed).toEqual(["Save as draft"]);
    });
    it("nor asks about what it would not press", async () => {
      set(buttons("Details"));
      await list();
      set(moved("Details: Buy now"));
      expect((await run(args("Details"))).pressed).toEqual([]);
      expect(fake.cards).toEqual([]);
    });
  });

  describe.each([["its words", text], ["an instruction", act]])("words the agent was never shown as a name, by %s", (_way, args) => {
    it("press nothing when several of different names have them, and name them", async () => {
      set(buttons("Delete all", "Delete selected"));
      const { pressed, failed, said } = await run(args("Delete"));
      expect([pressed, failed]).toEqual([[], true]);
      expect(said).toMatch(/\[\d+\] "Delete all", \[\d+\] "Delete selected"/);
    });
    it("press the one called exactly that, whatever stands beside it", async () => {
      set(buttons("Delete all", "Delete", "Delete selected"));
      expect((await run(args("Delete"))).pressed).toEqual(["Delete"]);
    });
  });

  describe("words that are only a part of the one name there", () => {
    it.each([["Delete", "Delete all"], ["Save", "Save as draft"], ["invoice 12", "Delete: invoice 12"], ["Checkout", "Checkout (2 items)"]])("%j press nothing for %j, and its whole name does", async (words, name) => {
      set(buttons(name, "Cancel"));
      const { pressed, failed, said } = await run(text(words));
      expect([pressed, failed]).toEqual([[], true]);
      expect(said).toContain(`"${name}"`);
      expect(fake.cards).toEqual([]);
      expect((await run(text(name))).pressed).toEqual([name]);
    });
    it.each(["Cart (2)", "Cart *", "● Cart"])("press %j: a counter or a mark says no more", async (name) => {
      set(buttons(name, "Cancel"));
      expect((await run(text("Cart"))).pressed).toEqual([name]);
    });
    it("press it by an instruction, which is a sentence and no name", async () => {
      set(buttons("Save changes", "Cancel"));
      expect((await run(act("the save button"))).pressed).toEqual(["Save changes"]);
    });
  });

  describe("a control is never out of reach by its number", () => {
    /** Its name goes on by itself while the test runs. */
    const ticking = (name: (left: number) => string) => {
      let left = 59;
      set(`<p>x</p><button id="c">${name(left)}</button>`);
      const timer = setInterval(() => { document.querySelector("#c")!.textContent = name(--left); }, 1_000);
      return { stop: () => clearInterval(timer), at: () => name(left) };
    };
    it.each([["Resend in 59s", (left: number) => `Resend in ${left}s`], ["Continue 0:59", (left: number) => `Continue 0:${left}`], ["Skip (59)", (left: number) => `Skip (${left})`]])("when it is a clock: %s", async (_what, name) => {
      const clock = ticking(name);
      try {
        const ref = (await list())[0].id;
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const { pressed, said } = await run({ action: "click", ref });
        expect(pressed, said).toEqual(["c"]);
      } finally { clock.stop(); }
    });
    it("but not on a yes: a clock on a button that is asked about is another question each time", async () => {
      const clock = ticking((left) => `Buy now ${left}s`);
      try {
        fake.answer = async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)); return true; };
        const ref = (await list())[0].id;
        await run({ action: "click", ref });
        expect(fake.cards.length).toBeLessThanOrEqual(4);
        expect(fake.pressed).toEqual([]);
      } finally { clock.stop(); }
    });
    it.each([["Open invoice 12", 1], ["Open row (1)", 9], ["Zoom level 3", 1]])("and %j is no clock, though its number goes on", async (was, by) => {
      const at = (n: number) => was.replace(/\d+/, (from) => String(Number(from) + n * by));
      let n = 0;
      set(known(at(0)));
      const timer = setInterval(() => { document.querySelector("#c")!.textContent = at(++n); }, was.includes("(") ? 1_000 : 700);
      try {
        const ref = (await list())[0].id;
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        // A counter in brackets is no part of a name that only opens something.
        expect((await run({ action: "click", ref })).pressed).toEqual(was.includes("(") ? ["c"] : []);
      } finally { clearInterval(timer); }
    });
    it("when its name is longer than the list shows", async () => {
      const name = `Show ${"every part of the winter order ".repeat(6)}`.trim();
      set(buttons(name));
      const ref = (await list())[0];
      expect(ref.name.length).toBeLessThan(name.length);
      expect((await run({ action: "click", ref: ref.id })).pressed).toEqual([name]);
    });
    it("and says what stands there when it is another", async () => {
      set(known("Post"));
      const ref = await numberOf("Post");
      set(known("Postpone"));
      expect((await byNumber(ref)).said).toContain('What stands there now is called "Postpone"');
    });
  });
});

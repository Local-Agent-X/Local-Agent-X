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
    it.each([["Cart (2)", "Cart (3)"], ["Inbox", "● Inbox (1)"], ["Save", "Saving"], ["Save changes", "Saving changes"]])("is still pressed when %j has become %j", async (was, now) => {
      set(known(was));
      const ref = await numberOf(was);
      set(known(now));
      const { pressed, said } = await byNumber(ref);
      expect(pressed).toEqual(["c"]);
      expect(said).toContain(`it is now called "${now}"`);
    });
    it.each([["Delay", "Delete"], ["Open Chair", "Open Chain"], ["Invoice 12", "Invoice 13"]])("and %j is not taken for %j", async (was, now) => {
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
    it("press the one control that has them, and say what it is called", async () => {
      set(buttons("Checkout (2 items)", "Cancel"));
      const { pressed, said } = await run(args("Checkout"));
      expect(pressed).toEqual(["Checkout (2 items)"]);
      expect(said).toContain("Checkout (2 items)");
    });
    it("press nothing when several of different names have them, and name them", async () => {
      set(buttons("Delete all", "Delete selected"));
      const { pressed, failed, said } = await run(args("Delete"));
      expect([pressed, failed]).toEqual([[], true]);
      expect(said).toMatch(/"Delete all", "Delete selected"/);
    });
    it("press the one called exactly that, whatever stands beside it", async () => {
      set(buttons("Delete all", "Delete", "Delete selected"));
      expect((await run(args("Delete"))).pressed).toEqual(["Delete"]);
    });
    // The one name there: pressed, and said. A list the agent was shown would have told it.
    it("press Delete all for Delete only when nothing else has the word", async () => {
      set(buttons("Delete all", "Cancel"));
      const { pressed, said } = await run(args("Delete"));
      expect(pressed).toEqual(["Delete all"]);
      expect(said).toContain("Delete all");
    });
  });
});

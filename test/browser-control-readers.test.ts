// Every way the browser finds a control (its number in the list, a selector, its
// words) and the look at the press must mean the same control by the same name:
// a yes is bound to what the first says and held against what the second says.
// Real pages in a real headless Chromium, through both backends.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import type { BrowserBackend } from "../src/browser/backend.js";
import type { ControlFacts } from "../src/browser/control-facts.js";
import { withPressGuard } from "../src/browser/press-guard.js";
import { factsOfSelected } from "../src/browser/selector-control.js";
import { approvedAsNamed, isApprovedToPay, runAsPressingCall, whatChanged } from "../src/browser/single-press.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource } from "../src/session/agent-binding.js";
import { BACKENDS, browser, CARD, openPage, page, pressed, run, seam, session, show, startSession } from "./helpers/money-press.js";

afterAll(() => browser?.close());

const LONG = "Delete the invoice for the winter order of the shop in Oslo that was sent twice in November 2026";
const SVG = `<svg width="20" height="20"><rect width="20" height="20"/></svg>`;
const ROW = (icon: string) => `<table><tr><td>PEACH MANGO</td><td>${icon}</td></tr><tr><td>STRAWBERRY</td><td><button>${SVG}</button></td></tr></table>`;
const BIG = "display:inline-block;padding:9px";
/** What the page has; `#go` is what the selector names. `words`: also found by them. */
const SHAPES: Array<[string, string, string?]> = [
  ["a button", `<button id="go">Archive</button>`, "Archive"],
  ["a long name", `<button id="go">${LONG}</button>`, LONG],
  ["a long name in parts", `<button id="go" style="cursor:pointer"><b>Delete</b> <span>${LONG}</span></button>`, LONG],
  ["a long label of its own", `<button id="go" aria-label="${LONG}, and more of it to be past every cut there is">x</button>`],
  ["an icon in a row", ROW(`<button id="go" title="Delete">${SVG}</button>`)],
  ["an icon in a row that is no button", ROW(`<i id="go" class="fa fa-trash" onclick="0" style="${BIG};width:20px;height:20px"></i>`)],
  ["an icon in a row with a handler of its own", ROW(`<i id="go" class="fa fa-trash" style="${BIG};width:20px;height:20px;cursor:pointer"></i>`)],
  ["an icon in a clickable row", `<div style="cursor:pointer;width:600px"><span>PEACH MANGO</span> <i id="go" class="icon-trash" style="${BIG};width:20px;height:20px"></i></div>`],
  ["a button with no name", `<button id="go">${SVG}</button>`],
  ["a name read out and another shown", `<button id="go" aria-label="Archive the thread">OK</button>`],
  ["a submit input", `<form><input id="go" type="submit" value="Archive"></form>`],
  ["an image input", `<form><input id="go" type="image" alt="Archive" width="30" height="30"></form>`],
  ["a link with a picture", `<a id="go" href="#x"><img alt="Archive" width="30" height="30"></a>`],
  ["a label around its box", `<label id="go"><input type="checkbox"> Archive after a month</label>`, "Archive after a month"],
  ["a label beside its box", `<input type="checkbox" id="c"><label id="go" for="c">Archive after a month</label>`, "Archive after a month"],
  ["a box in its label", `<label>Archive <input id="go" type="checkbox"></label>`],
  ["a drawn button", `<div id="go" role="button" style="${BIG}"><span role="img">*</span> Archive</div>`, "Archive"],
  ["a button drawn in a link", `<a href="#x"><span id="go" role="button" style="${BIG}">Archive</span></a>`, "Archive"],
  ["an element with a handler", `<div id="go" onclick="0" style="${BIG}"><b>Archive</b></div>`, "Archive"],
  ["one drawn as clickable", `<div id="go" style="${BIG};cursor:pointer"><b>Archive</b> now</div>`, "Archive"],
  ["one that takes the focus", `<div id="go" tabindex="0" style="${BIG}">Archive</div>`],
  ["a summary", `<details><summary id="go">Archive</summary>text</details>`, "Archive"],
  ["a menu item", `<ul role="menu"><li id="go" role="menuitem">Archive</li></ul>`, "Archive"],
  ["a rich-text box", `<div id="go" contenteditable="true" aria-label="Archive">text</div>`],
  ["a text in a region with a handler", `<div onclick="0" style="width:600px"><p>Terms</p><p id="go">Archive</p></div>`, "Archive"],
  ["plain text", `<p id="go">Archive</p>`, "Archive"],
  ["a long plain text", `<p id="go">${LONG} ${LONG}</p>`],
  ["a drawn box over the real one", `<div id="go" style="position:relative;width:30px;height:30px"><input type="checkbox" aria-label="Archive" style="opacity:0;position:absolute"><span style="position:absolute;inset:0;background:#ccc"></span></div>`],
  ["one in a shadow root", `<div id="h"></div><script>h.attachShadow({ mode: "open" }).innerHTML = '<button id="go">Archive</button>'</script>`],
];

const backend = () => seam.manager as BrowserBackend;

describe.skipIf(!browser)("whoever reads a control", () => {
  beforeAll(openPage);
  describe.each(BACKENDS)("%s", (_name, make) => {
    beforeEach(() => { startSession(make); seam.answer = async () => true; });

    /** The press of `click`, held against a yes to `found`. */
    async function heldAgainst(found: ControlFacts | null, click: () => Promise<unknown>) {
      let read: ControlFacts[] | null | undefined;
      const result = await runAsPressingCall(30_000, undefined, async () => {
        approvedAsNamed(found ?? undefined, found === null, true);
        const taken = (press: { controls: ControlFacts[] | null }) => { read = press.controls; return whatChanged(press.controls) ?? (isApprovedToPay(press.controls ?? undefined) ? null : "not covered"); };
        const { stopped } = await withPressGuard({ sessionId: session, pageUrl: () => page.url(), cleared: () => false, taken }, click);
        return stopped?.why ?? "covered";
      });
      return { result, read };
    }
    const saysTheSame = ({ result, read }: Awaited<ReturnType<typeof heldAgainst>>, found: ControlFacts | null) => {
      expect(read, "the press was looked at").toBeDefined();
      expect(result, `${JSON.stringify(found)} against ${JSON.stringify(read)}`).toBe("covered");
    };

    it.each(SHAPES)("%s, by selector", async (_what, body) => {
      await show(body);
      const answer = await backend().controlAt("#go");
      const found = answer && !("text" in answer) ? factsOfSelected(answer) : null;
      const held = await heldAgainst(found, () => backend().click("#go"));
      saysTheSame(held, found);
      expect((found?.pressed ?? []).map((one) => one.name)).toEqual(expect.arrayContaining((held.read ?? []).filter((one) => !one.weak).map((one) => one.name)));
    });

    it.each(SHAPES.filter(([, , words]) => words))("%s, by its words", async (_what, body, words) => {
      await show(body);
      // A line of a button is not its name: nothing is found by it, nor pressed.
      if (_what === "a long name in parts") { await expect(backend().controlAt({ text: words! })).rejects.toThrow("Nothing was pressed"); return; }
      const found = await backend().controlAt({ text: words! });
      saysTheSame(await heldAgainst(found, () => backend().clickByText(words!)), found);
    });

    it.each(SHAPES)("%s, by its number", async (what, body) => {
      await show(body);
      const at = await page.evaluate(`(() => { const el = document.querySelector("#go") || h.shadowRoot.querySelector("#go"); const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; })()`) as { l: number; t: number; r: number; b: number };
      const ref = (await backend().observe()).currentRefs.find(({ rect }) => rect.x >= at.l && rect.x <= at.r && rect.y >= at.t && rect.y <= at.b);
      if (!ref) { /* not in the list the agent reads */ expect(["a link with a picture", "a label beside its box", "plain text", "a long plain text", "one in a shadow root", "a summary", "a text in a region with a handler", "a drawn box over the real one"]).toContain(what); return; }
      saysTheSame(await heldAgainst(ref, () => backend().clickByRef(ref.id)), ref);
    });

    it("a yes to one button with no name is not one to another", async () => {
      await show(`<button id="go">${SVG}</button>`);
      const answer = await backend().controlAt("#go");
      const found = factsOfSelected(answer as Exclude<typeof answer, null | { text: string }>);
      await page.evaluate(`document.querySelector("#go").outerHTML = '<button id="go"><img width="20" height="20"></button>'`);
      expect((await heldAgainst(found, () => backend().click("#go"))).result).toContain("no longer what you said yes to");
    });

    it("a long order button on a card page is one card, by selector, number and words", async () => {
      const name = "Buy now: winter order for Oslo shop with twelve boxes of peach mango tea sent before Christmas 2026";
      for (const args of [{ action: "click", selector: "#go" } as Record<string, unknown>, { action: "click_text", text: name }, { action: "act", text: `click ${name}` }]) {
        startSession(make);
        await show(`${CARD}<button id="go">${name}</button>`);
        seam.answer = async () => true;
        const { content } = await run(args);
        expect(seam.asked, JSON.stringify([args, content])).toHaveLength(1);
        expect(await pressed(), JSON.stringify(args)).toEqual(["go"]);
      }
    });

    it("an order button known by its long name's end is one card by a key", async () => {
      await show(`${CARD}<button id="go">${LONG} Buy now</button>`);
      await page.focus("#go");
      await run({ action: "press", key: "Enter" });
      expect(seam.asked).toHaveLength(1);
      expect(await pressed()).toContain("go");
    });

    describe("by a personal agent", () => {
      let dir = "";
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "lax-readers-"));
        const bindings = createAgentBindingStore(join(dir, "bindings.json"));
        bindings.set(session, "tpl-rita");
        _setAgentBindingsForTest(bindings);
        setBoundAgentSource({
          toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => undefined, label: () => undefined,
          freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }), browser: () => ({ own: true, blockedSites: [] }), readOnlyTrusted: () => false,
        });
      });
      afterEach(() => { _setAgentBindingsForTest(null); setBoundAgentSource(null); rmSync(dir, { recursive: true, force: true }); });

      it.each([["a long name", `<button id="go">${LONG}</button>`], ["an icon in a row", ROW(`<button id="go" title="Delete">${SVG}</button>`)]])("the yes to a delete by selector presses it: %s", async (_what, body) => {
        await show(body);
        const result = await run({ action: "click", selector: "#go" });
        expect(seam.asked.map((card) => card.toolName)).toEqual(["browser.agent_commit"]);
        expect(result.isError, String(result.content)).toBeFalsy();
        expect(await pressed()).toEqual(["go"]);
      });

      const BANK = "https://www.chase.com/transfer";
      it.each([
        ["a button with no name", `<button id="go">${SVG}</button>`], ["a label", `<label id="go"><input type="checkbox"> Weekly</label>`],
        ["plain text", `<p id="go">Weekly</p>`], ["a long plain text", `<p id="go">${LONG} ${LONG}</p>`], ["a long name", `<button id="go">${LONG}</button>`],
      ])("on a bank's page is one card for %s", async (_what, body) => {
        await show(body, BANK);
        const { content } = await run({ action: "click", selector: "#go" });
        expect(seam.asked.map((card) => card.toolName), String(content)).toEqual(["browser.pay"]);
        expect(content).toContain("approved this press as a payment step");
      });

      it("and by number for a button with no name", async () => {
        await show(`<button id="go">${SVG}</button>`, BANK);
        const [ref] = (await backend().observe()).currentRefs;
        await run({ action: "click", ref: ref.id });
        expect(seam.asked).toHaveLength(1);
        expect(await pressed()).toEqual(["go"]);
      });

      it.each([
        ["a button with no name that is another by then", `<button id="go">${SVG}</button>`, `<button id="go"><img width="20" height="20"></button>`],
        ["a text that is a button by then", `<p id="go">Weekly</p>`, `<button id="go">Send it all</button>`],
      ])("a yes there does not cover %s", async (_what, before, after) => {
        const answers = [async () => { await page.evaluate((html) => { document.querySelector("#go")!.outerHTML = html; }, after); return true; }, async () => false];
        seam.answer = () => answers.shift()!();
        await show(before, BANK);
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(2);
        expect(await pressed()).toEqual([]);
      });

      it("nor the same button on another site", async () => {
        const body = `<button id="go">${SVG}</button>`;
        const answers = [async () => { await show(body, "https://www.paypal.com/myaccount"); return true; }, async () => false];
        seam.answer = () => answers.shift()!();
        await show(body, BANK);
        await run({ action: "click", selector: "#go" });
        expect(seam.asked).toHaveLength(2);
        expect(await pressed()).toEqual([]);
      });
    });
  });
});

// A button with something drawn over it, pressed in a real page by either
// browser: the click reaches that button or nothing, and what lies there is named.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { BACKENDS, browser, frame, frames, openPage, pressed, refOf, run, show, startSession } from "./helpers/money-press.js";

afterAll(() => browser?.close());

const BOX = "position:absolute;left:40px;top:40px;width:200px;height:50px;margin:0";
const TARGET = `<button id="it" style="${BOX}">Continue</button>`;
const over = (tag: string, id: string, text = "", css = "") => `<${tag} id="${id}" style="${BOX};z-index:2;${css}">${text}</${tag}>`;

/** [what covers all of it, the page, what the answer names] */
const COVERED: Array<[string, string, string]> = [
  ["another button", TARGET + over("button", "promo", "Claim offer"), "button#promo"],
  ["a link", TARGET + over("a href='#x'", "ad", "Shop gifts", "display:block"), "a#ad"],
  ["a layer nobody can see", TARGET + over("div", "veil"), "div#veil"],
  ["a button in a shadow root", `${TARGET}<x-promo id="host" style="${BOX};z-index:2;display:block"></x-promo>
    <script>host.attachShadow({ mode: "open" }).innerHTML = '<button id="inner" style="width:200px;height:50px">Claim offer</button>'</script>`, "button#inner"],
  ["the clickable card around it", `<div id="card" aria-label="Offer" onclick="pressed.push('card')" style="position:relative;width:400px;height:200px">
    <button id="it" style="${BOX};pointer-events:none">Continue</button></div>`, "div#card"],
];

describe.skipIf(!browser)("a covered button on a real page", () => {
  beforeAll(openPage);
  // External Chrome waits long for a cover to leave, so one case here; the rule
  // is the same one (browser-press-point.test.ts has every case of it).
  it("external Chrome: nothing is pressed when another button covers it", async () => {
    startSession(BACKENDS[0][1]);
    await show(COVERED[0][1]);
    expect((await run({ action: "click", ref: await refOf("Continue") })).isError).toBe(true);
    expect(await pressed()).toEqual([]);
  }, 60_000);

  describe("in-app view", () => {
    beforeEach(() => startSession(BACKENDS[1][1]));

    it.each(COVERED)("by %s: nothing is pressed, by ref", async (_what, body, cover) => {
      await show(body);
      const answer = await run({ action: "click", ref: await refOf("Continue") });
      expect(await pressed()).toEqual([]);
      expect(answer.isError).toBe(true);
      expect(answer.content).toContain(cover);
    }, 30_000);

    it.each(COVERED)("by %s: nothing else is pressed, by its text or its selector", async (_what, body) => {
      await show(body);
      await run({ action: "click_text", text: "Continue" });
      expect(await pressed()).toEqual([]);
      await show(body);
      await run({ action: "click", selector: "#it" });
      // A click by selector may go to the element itself, whatever is over it.
      expect((await pressed())[0] ?? "it").toBe("it");
    }, 30_000);

    it("a button that nothing covers is pressed once, also through its own icon", async () => {
      await show(`<button id="it" style="${BOX}"><i style="display:block;width:180px;height:40px"></i>Continue</button>`);
      await run({ action: "click", ref: await refOf("Continue") });
      expect(await pressed()).toEqual(["it"]);
    }, 30_000);

    it.each([["another button", "button"], ["an icon", "span"]])("a button whose middle only %s covers is pressed beside it", async (_what, tag) => {
      const badge = `<${tag} id="badge" style="position:absolute;left:125px;top:50px;width:30px;height:30px;padding:0;z-index:2;display:block">?</${tag}>`;
      for (const args of [{ action: "click" }, { action: "click_text", text: "Continue" }]) {
        await show(TARGET + badge);
        await run("text" in args ? args : { ...args, ref: await refOf("Continue") });
        expect(await pressed()).toEqual(["it"]);
      }
    }, 30_000);

    // The frame's own page puts "Delete" right above "Continue": a point worked
    // out wrong by the frame's border or size is Delete's.
    const STACKED = ["Delete", "Continue", "Archive"].map((name, i) =>
      `<button style="position:absolute;left:0;top:${i * 30}px;width:200px;height:30px" onclick="parent.pressed.push('${name}')">${name}</button>`).join("");
    it.each([
      ["a border", "border:30px solid red"], ["padding", "border:0;padding:30px"], ["a larger size", "border:0;transform:scale(2);transform-origin:0 0"],
      ["a smaller size", "border:0;transform:scale(.5);transform-origin:0 0"], ["zoom", "border:4px solid;zoom:2"],
    ])("a button in a frame drawn with %s is the one pressed", async (_what, css) => {
      frames.set("https://shop.test/inner", `<body style="margin:0">${STACKED}`);
      for (const args of [{ action: "click" }, { action: "click_text", text: "Continue" }]) {
        await show(frame("https://shop.test/inner", `width:300px;height:120px;${css}`));
        await run("text" in args ? args : { ...args, ref: await refOf("Continue") });
        expect(await pressed()).toEqual(["Continue"]);
      }
    }, 30_000);

    it("a button in a frame drawn at an angle is not guessed at", async () => {
      frames.set("https://shop.test/inner", `<body style="margin:0">${STACKED}`);
      await show(frame("https://shop.test/inner", "width:200px;height:90px;border:0;transform:rotate(180deg)"));
      expect((await run({ action: "click", ref: await refOf("Archive") })).isError).toBe(true);
      expect(await pressed()).toEqual([]);
    }, 30_000);

    it.each([["another button", "button"], ["a layer", "div"]])("nothing is pressed when %s comes over it with the mouse", async (_what, tag) => {
      const page = `<style>#w{position:absolute;left:40px;top:40px;width:200px;height:50px} #buy{display:none;position:absolute;inset:0;width:200px;height:50px} #w:hover #buy{display:block}</style>
        <div id="w"><button id="it" style="width:200px;height:50px">Continue</button><${tag} id="buy">Buy it</${tag}></div>`;
      for (const args of [{ action: "click" }, { action: "click_text", text: "Continue" }]) {
        await show(page);
        const answer = await run("text" in args ? args : { ...args, ref: await refOf("Continue") });
        expect(await pressed()).toEqual([]);
        expect(answer.isError).toBe(true);
        expect(answer.content).toContain(`${tag}#buy`);
      }
    }, 30_000);

    it("a card with a button in its middle is pressed beside that button", async () => {
      await show(`<div id="it" role="button" tabindex="0" aria-label="Open project" onclick="pressed.push('card')" style="width:300px;height:100px;display:flex;align-items:center;justify-content:center">
        <button id="del" style="width:80px;height:40px">Delete</button></div>`);
      await run({ action: "click", ref: await refOf("Open project") });
      expect(await pressed()).not.toContain("del");
      expect((await pressed()).length).toBeGreaterThan(0);
    }, 30_000);

    it("a link over two lines is pressed on its words", async () => {
      await show(`<p id="para" style="width:300px;font:16px/40px monospace">Aaaaaaaaaaaaaaaaaaaaaa <a id="it" href="#a">terms of the service</a> bbbb <a href="#b">bbbb</a></p>`);
      const answer = await run({ action: "click", ref: await refOf("terms of the service") });
      expect(answer.isError).toBeFalsy();
      expect(await pressed()).toEqual(["it"]);
    }, 30_000);

    it("a button the mouse goes through is not said to be pressed", async () => {
      await show(`<div id="w" style="position:relative;width:300px;height:100px"><button id="it" style="pointer-events:none">Continue</button></div>`);
      expect((await run({ action: "click", ref: await refOf("Continue") })).isError).toBe(true);
    }, 30_000);

    it("words the mouse goes through press the control they are in", async () => {
      await show(`<ul id="list" onclick="pressed.push('list')"><li style="height:30px"><span style="pointer-events:none">Blue</span></li><li>Red</li></ul>`);
      expect((await run({ action: "click_text", text: "Blue" })).isError).toBeFalsy();
      expect(await pressed()).toContain("list");
    }, 30_000);

    it("a button in a frame, under a button of the page around it, is not pressed, nor is the other", async () => {
      frames.set("https://shop.test/inner", `<body style="margin:0"><button style="${BOX}" onclick="parent.pressed.push('inner')">Continue</button>`);
      await show(`<div style="position:absolute;left:0;top:0">${frame("https://shop.test/inner", "width:300px;height:150px;border:0")}</div>${over("button", "promo", "Claim offer")}`);
      const answer = await run({ action: "click", ref: await refOf("Continue") });
      expect(await pressed()).toEqual([]);
      expect(answer.content).toContain("button#promo");
    }, 30_000);
  });
});

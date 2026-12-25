// Filling a field over CDP keeps the text's line breaks, in a real page. A
// rich-text box is typed line by line: its editor hears a line break, not one
// text with newlines inside it. Skipped where Playwright's Chromium is absent.
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fillRef } from "./actions.js";
import type { DurableRef, ObservationRegistry } from "./observation.js";

const browser: Browser | null = await import("playwright").then(({ chromium }) => chromium.launch({ headless: true })).catch(() => null);
afterAll(() => browser?.close());

const PAGE = `<div id="rich" contenteditable="true">old</div><textarea id="area">old</textarea>
<form onsubmit="window.submitted = true; return false"><input id="line" value="old"></form>
<script>window.heard = []; addEventListener("beforeinput", (e) => heard.push(e.inputType + ":" + (e.data ?? "")), true)</script>`;

describe.skipIf(!browser)("line breaks in a fill", () => {
  let page: Awaited<ReturnType<Browser["newPage"]>>;
  beforeAll(async () => { page = await browser!.newPage(); });

  async function fill(id: string, tag: string, value: string) {
    await page.setContent(PAGE);
    const ref = { id: 1, role: "textbox", name: "", tag, type: "", xpath: `//*[@id="${id}"]`, ids: { id }, inViewport: true, rect: { x: 0, y: 0, width: 1, height: 1 } } as unknown as DurableRef;
    const result = await fillRef(page, { recoverStaleRef: () => ref } as unknown as ObservationRegistry, 1, value);
    expect(result.ok).toBe(true);
    return await page.evaluate(`(() => { const el = document.getElementById("${id}"); return { text: el.value ?? el.innerText, heard: window.heard, submitted: !!window.submitted }; })()`) as { text: string; heard: string[]; submitted: boolean };
  }

  it("a rich-text box gets each line and each break", async () => {
    const { text, heard } = await fill("rich", "DIV", "one\ntwo\n\nfour");
    expect(text).toBe("one\ntwo\n\nfour");
    expect(heard.filter((h) => h.startsWith("insert"))).toEqual([
      "insertText:one", "insertLineBreak:", "insertText:two", "insertLineBreak:", "insertLineBreak:", "insertText:four",
    ]);
  });

  it("a text area keeps them, and a one-line input is not submitted", async () => {
    expect((await fill("area", "TEXTAREA", "one\ntwo")).text).toBe("one\ntwo");
    expect(await fill("line", "INPUT", "one\ntwo")).toMatchObject({ text: "one two", submitted: false });
  });
});

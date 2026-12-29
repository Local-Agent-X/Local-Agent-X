// What a real page holds in its fields, read before a press in a chat
// restricted after a leak: every kind of field, wherever it is, in either browser.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { readOpenPage } from "../src/browser/filled-fields.js";
import { BACKENDS, browser, frame, frames, openPage, page, SHOP, show, startSession } from "./helpers/money-press.js";

afterAll(() => browser?.close());

const INNER = "https://other.test/form", WIDE = "width:300px;height:200px";
const PLACES: Array<[string, string, string?]> = [
  ["an input", `<input value="Austin">`],
  ["a text area", `<textarea>Austin</textarea>`],
  ["a choice", `<select><option value="Austin" selected>Texas</option></select>`],
  ["text typed into the page", `<div contenteditable>Austin</div>`],
  ["an open shadow root", `<x-a id="host"></x-a><script>host.attachShadow({ mode: "open" }).innerHTML = '<input value="Austin">'</script>`],
  ["a closed shadow root with only a text area", `<x-a id="host"></x-a><script>host.attachShadow({ mode: "closed" }).innerHTML = '<textarea>Austin</textarea>'</script>`],
  ["a frame of another site", frame(INNER, WIDE), `<input value="Austin">`],
];

describe.skipIf(!browser)("the filled-in fields of a real page", () => {
  beforeAll(openPage);
  describe.each(BACKENDS)("%s", (name, make) => {
    beforeEach(() => { frames.clear(); startSession(make); });
    const read = () => readOpenPage(name === "in-app view" ? "view" : page);

    it.each(PLACES)("%s", async (_what, body, inner) => {
      if (inner) frames.set(INNER, inner);
      await show(body);
      const got = await read();
      expect(got.filled).toContain("Austin");
      expect(got).toMatchObject({ url: SHOP, password: false, file: false, unread: false });
    }, 30_000);

    it("a password is seen, the site's own hidden values are not, and a page can't answer for itself", async () => {
      await show(`<input type="password" value="hunter2"><input type="hidden" value="csrf-1">
        <script>Object.defineProperty(HTMLInputElement.prototype, "value", { get: () => "" }); document.querySelectorAll = () => [];</script>`);
      const got = await read();
      expect(got.password).toBe(true);
      expect(got.filled).toEqual(["hunter2"]);
    }, 30_000);

    it("more text than is read, in the page or a frame, is said to be unread", async () => {
      const long = `<textarea>${"word ".repeat(210_000)}</textarea>`;
      await show(long);
      expect((await read()).unread).toBe(true);
      frames.set(INNER, long);
      await show(frame(INNER, WIDE));
      expect((await read()).unread).toBe(true);
    }, 30_000);
  });
});

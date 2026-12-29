// What browser-order-every-way.test.ts cannot show without a real browser: the
// selector engines of external Chrome, and buttons in a frame and a shadow root.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { BACKENDS, browser, openPage, page, pressed, refOf, run, seam, show, startSession } from "./helpers/money-press.js";

afterAll(() => browser?.close());
const SELECTORS = [".k", "text=Pay $12.00", 'text="Pay $12.00"', "button:has-text(\"Pay\")", 'role=button[name="Pay $12.00"]', "xpath=//button", "//main/button", "main >> button"];

describe.skipIf(!browser)("an order button on a page that takes no card", () => {
  beforeAll(openPage);
  describe.each(BACKENDS)("%s", (name, make) => {
    beforeEach(() => { startSession(make); });
    it.each(SELECTORS)("asks by %s, or nothing is found and nothing pressed", async (selector) => {
      await show(`<main><p>One lamp</p><button class="k" id="go">Pay $12.00</button></main>`);
      const result = await run({ action: "click", selector });
      expect(await pressed()).toEqual([]);
      if (seam.asked.length === 0) {
        expect(name).toBe("in-app view");
        expect(result.isError).toBe(true);
      } else expect(seam.asked.map((card) => card.toolName)).toEqual(["browser.place_order"]);
    });
    it("asks in a frame, by number, by words and by a key", async () => {
      const framed = `<iframe srcdoc='<body style="margin:0"><button id="in" style="width:200px;height:40px">Buy now</button>' style="width:300px;height:80px"></iframe>`;
      for (const how of ["ref", "key"]) {
        seam.asked.length = 0;
        await show(framed);
        if (how === "key") await page.frames()[1].focus("#in");
        await run(how === "ref" ? { action: "click", ref: await refOf("Buy now") } : { action: "press", key: "Enter" });
        expect(seam.asked.map((card) => card.toolName), how).toEqual(["browser.place_order"]);
      }
    });
    it("asks in a shadow root the list does not have, by a selector and by a key", async () => {
      const shadowed = `<div id="h"></div><script>h.attachShadow({ mode: "open" }).innerHTML = '<button class="k">Buy now</button>'</script>`;
      for (const how of ["selector", "key"]) {
        seam.asked.length = 0;
        await show(shadowed);
        if (how === "key") await page.evaluate("h.shadowRoot.querySelector('button').focus()");
        await run(how === "selector" ? { action: "click", selector: ".k" } : { action: "press", key: "Enter" });
        expect(seam.asked.map((card) => card.toolName), how).toEqual(["browser.place_order"]);
      }
    });
  });
});

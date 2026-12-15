// A fill types into a field the selector names, not the first thing it names.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { executePlan } from "./step-actions.js";

const chromiumAvailable = await (async () => {
  try {
    const { chromium } = await import("playwright");
    await (await chromium.launch({ headless: true })).close();
    return true;
  } catch {
    return false;
  }
})();

// A group labelled "Tip" (its preset buttons) ahead of the field labelled
// "Custom tip %": a label pattern for the tip names both.
const TIP_PAGE = `<!doctype html><html><body>
  <div role="group" aria-label="Tip"><button>15%</button><button>20%</button></div>
  <label for="custom">Custom tip %</label><input id="custom" type="number">
  <fieldset><legend>Notes</legend><p>none</p></fieldset>
</body></html>`;

describe.skipIf(!chromiumAvailable)("a scenario fill", () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
  });
  afterAll(async () => { await browser?.close(); });

  it("types into the field a label pattern names, past a group of the same name", async () => {
    await page.setContent(TIP_PAGE);
    const done = await executePlan(page, { action: "fill", selector: "/tip/i", value: "0" } as never);
    expect(done.status).toBe("ok");
    expect(await page.locator("#custom").inputValue()).toBe("0");
  });

  it("hands a selector that names nothing back to the planner instead of failing the step", async () => {
    await page.setContent(TIP_PAGE);
    const done = await executePlan(page, { action: "fill", selector: "/custom amount/i", value: "0" } as never);
    expect(done.status).toBe("ok");
    expect(done.outcome).toMatch(/names nothing on the page.*nothing was typed/);
    const click = await executePlan(page, { action: "click", selector: "role=button[name=/25%/]" } as never);
    expect(click).toMatchObject({ status: "ok", outcome: expect.stringMatching(/names nothing.*nothing was clicked/) });
  }, 30_000);

  it("presses the keys of text a number field refuses, as a person would", async () => {
    await page.setContent(`<label for="bill">Bill total</label><input id="bill" type="number"><p id="msg"></p>
      <script>document.getElementById("bill").addEventListener("input", (e) => { document.getElementById("msg").textContent = e.target.value === "" ? "Enter a number" : ""; });</script>`);
    const done = await executePlan(page, { action: "fill", selector: "label=Bill total", value: "abc" } as never);
    expect(done.status).toBe("ok");
    expect(await page.locator("#bill").inputValue()).toBe("");
  });

  it("still fails the step when the selector names nothing that takes text", async () => {
    await page.setContent(TIP_PAGE);
    const done = await executePlan(page, { action: "fill", selector: "/notes/i", value: "x" } as never);
    expect(done.status).toBe("fail");
    expect(done.driverError).toMatch(/not an <input>/);
  });
});

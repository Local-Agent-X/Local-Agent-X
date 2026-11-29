// Shop Helper's chat widget is a Shadow DOM panel, and the driver read the page
// with body.innerText, which stops at a shadow root: the judge never saw the
// widget's answers and five scenarios of a working app failed (2026-11-29).
// Real browser: what is pinned is what Chromium actually returns.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { readVisiblePage } from "./page-reading.js";

let browser: Browser | null = null;
let page: Page;

beforeAll(async () => {
  const { chromium } = await import("playwright");
  try { browser = await chromium.launch(); } catch { return; /* no browser on this machine */ }
  page = await browser.newPage();
  await page.setContent(`
    <h1>Sunrise Nutrition</h1>
    <shop-helper></shop-helper>
    <closed-panel style="display:none"></closed-panel>
    <script>
      const host = document.querySelector("shop-helper");
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = '<div class="panel"><p>Whey Protein Vanilla is $39.99.</p><input name="question" aria-label="Ask a question"><button>Send</button><inner-card></inner-card></div>';
      root.querySelector("inner-card").attachShadow({ mode: "open" }).innerHTML = "<span>Answered on your device</span>";
      document.querySelector("closed-panel").attachShadow({ mode: "open" }).innerHTML = "<p>Hidden draft answer</p>";
    </script>`);
}, 60_000);

afterAll(async () => { await browser?.close(); });

describe("readVisiblePage", () => {
  it("reads text inside open shadow roots, nested ones too, marked with their host", async () => {
    if (!browser) return;
    const { text } = await readVisiblePage(page);
    expect(text).toContain("Sunrise Nutrition");
    expect(text).toContain("[inside <shop-helper>]");
    expect(text).toContain("Whey Protein Vanilla is $39.99.");
    expect(text).toContain("Answered on your device");
  });

  it("skips a shadow root whose host is hidden", async () => {
    if (!browser) return;
    expect((await readVisiblePage(page)).text).not.toContain("Hidden draft answer");
  });

  it("lists the controls inside a shadow root", async () => {
    if (!browser) return;
    const { controls } = await readVisiblePage(page);
    expect(controls).toContain("input[name=question,type=text,label=Ask a question]");
    expect(controls).toContain("button[name=,type=submit,label=Send]");
  });

  // The planner skipped a field it could not name (a <label for> it was not
  // shown) and guessed /dashboard/budget for an app routed at #/budget
  // (Shop Helper, 2026-11-29).
  it("names a field by its label with its value, and lists where links really go", async () => {
    if (!browser) return;
    const other = await browser.newPage();
    await other.setContent(`<label for="b">Monthly cloud answer budget</label><input id="b" type="number" value="0"><nav><a href="#/budget">Budget</a><a href="#/insights">Insights</a></nav>`);
    const { controls, links } = await readVisiblePage(other);
    expect(controls).toEqual(["input[name=,type=number,label=Monthly cloud answer budget,value=0]"]);
    expect(links).toEqual(["Budget -> #/budget", "Insights -> #/insights"]);
    await other.close();
  });
});

// The embed snippet sat in a read-only text box, whose contents are in no
// element's text: the judge never saw a snippet the page showed.
describe("what a text box holds", () => {
  it("is part of the page's text, under the box's label", async () => {
    if (!browser) return;
    const other = await browser.newPage();
    await other.setContent(`<label for="s">Your snippet</label><textarea id="s" readonly><script src="/widget.js" data-store="abc123"></script></textarea>`);
    expect((await readVisiblePage(other)).text).toContain('[Your snippet holds]\n<script src="/widget.js" data-store="abc123"></script>');
    await other.close();
  });
});

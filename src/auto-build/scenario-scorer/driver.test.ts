// A scenario step can name several actions. The driver took one per step, so
// "click Sign in, choose the account, then save" stopped after the first click
// and the owner-onboarding scenario failed on an app that worked (Shop Helper,
// 2026-11-29). The browser is a stand-in: what is pinned is how many actions a
// step takes and how the step is reported.
import { errors, type Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { endsBeforeItsSend, scenarioWindowWidth, MAX_ACTIONS_PER_STEP, PAGE_AFTER_CHARS, pageTextAfter, runStep, browserSurface } from "./driver.js";
import { absoluteUrl, appeared, executePlan, fillText, locate } from "./step-actions.js";
import type { StepActionPlan } from "./step-planner.js";

function fakePage(failOn?: string, failure?: () => Error) {
  const clicked: string[] = [];
  const page = {
    url: () => "http://127.0.0.1:5173/",
    title: async () => "Shop Helper",
    locator: (selector: string) => ({
      innerText: async () => "Sign in",
      // Every selector here names one element (step-actions.ts namesNothing).
      count: async () => 1,
      first: () => ({
        isDisabled: async () => false,
        click: async () => {
          if (selector === failOn) throw failure ? failure() : new errors.TimeoutError(`locator.click: Timeout 30000ms exceeded waiting for ${selector}`);
          clicked.push(selector);
        },
        fill: async () => {},
        waitFor: async () => {},
      }),
      // A fill asks which matches take text (step-actions.ts fillable): none
      // here, so it types into the first match, as before.
      and: () => ({ count: async () => 0 }),
    }),
    $$eval: async () => ({ text: "Sign in", controls: [] as string[], links: [] as string[] }),
    waitForLoadState: async () => {},
    getByText: () => ({ first: () => ({ isVisible: async () => true }) }),
  };
  return { page: page as unknown as Page, clicked };
}

function planner(plans: StepActionPlan[]) {
  const asked: Array<readonly string[] | undefined> = [];
  const fn = vi.fn(async (input: { actionsTaken?: readonly string[] }) => {
    asked.push(input.actionsTaken);
    return plans.shift() ?? { action: "done" as const };
  });
  return { fn, asked };
}

const click = (selector: string): StepActionPlan => ({ action: "click", selector });

describe("runStep", () => {
  it("can reach a required form from another tab without treating the hidden field as available", async ({ skip }) => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch().catch(() => null);
    if (!browser) return skip("Chromium unavailable");
    try {
      const page = await browser.newPage();
      await page.setContent(`<button onclick="document.querySelector('form').hidden=false">Entry view</button>
        <form hidden><label>Activity<input></label><button type="button" onclick="document.querySelector('output').textContent=document.querySelector('input').value">Save</button></form><output></output>`);
      const step = await runStep(browserSurface(page), "Enter rowing and save it", "Entry from another view", 4, async ({ snapshot, actionsTaken }) => {
        if (!actionsTaken?.length) {
          expect(snapshot).not.toContain("label=Activity");
          expect(snapshot).toContain("label=Entry view");
          return click("text=Entry view");
        }
        expect(snapshot).toContain("label=Activity");
        if (actionsTaken.length === 1) return { action: "fill", selector: "label=Activity", value: "rowing" };
        if (actionsTaken.length === 2) return click("text=Save");
        return { action: "done" };
      });
      expect(step.status).toBe("ok");
      expect(await page.locator("output").innerText()).toBe("rowing");
    } finally { await browser.close(); }
  });

  it("takes every action a step names, telling the planner what it has done so far", async () => {
    const { page, clicked } = fakePage();
    const { fn, asked } = planner([click("text=Sign in"), click("text=Owner Test"), click("role=button[name=/Save/i]")]);
    const step = await runStep(browserSurface(page), "Click Sign in, choose the account, then save", "Owner onboarding", 3, fn);
    expect(clicked).toEqual(["text=Sign in", "text=Owner Test", "role=button[name=/Save/i]"]);
    expect(step.status).toBe("ok");
    expect(step.action).toBe("click → text=Sign in; click → text=Owner Test; click → role=button[name=/Save/i]");
    expect(fn).toHaveBeenCalledTimes(4);
    expect(asked[0]).toEqual([]);
    expect(asked[2]).toEqual(["click → text=Sign in: clicked text=Sign in; now at http://127.0.0.1:5173/", "click → text=Owner Test: clicked text=Owner Test; now at http://127.0.0.1:5173/"]);
  });

  it("stops at the cap when the planner never says done", async () => {
    const { page, clicked } = fakePage();
    const fn = vi.fn(async () => click("text=Again"));
    const step = await runStep(browserSurface(page), "Click it", "s", 1, fn);
    expect(clicked).toHaveLength(MAX_ACTIONS_PER_STEP);
    // Every click worked; only the planner looped. Not the app's failure: the
    // step keeps what its actions earned, and the judge reads the note.
    expect(step.status).toBe("ok");
    expect(step.driverError).toBeUndefined();
    expect(step.outcome).toContain(`the planner took ${MAX_ACTIONS_PER_STEP} actions without calling the step done`);
  });

  it("fails the step at the action that failed, keeping what ran before it", async () => {
    const { page, clicked } = fakePage("text=Missing");
    const { fn } = planner([click("text=Sign in"), click("text=Missing"), click("text=Never")]);
    const step = await runStep(browserSurface(page), "Click Sign in, then Missing, then Never", "s", 2, fn);
    expect(clicked).toEqual(["text=Sign in"]);
    expect(step.status).toBe("fail");
    // A button the app does not have is the app's failure, judged like any other.
    expect(step.driverError).toBeUndefined();
    expect(step.outcome).toContain("click failed: locator.click: Timeout 30000ms exceeded");
    expect(step.action).toBe("click → text=Sign in; click → text=Missing");
  });

  it("leaves a step unverified only when the browser itself broke", async () => {
    const { page } = fakePage("text=Save", () => new Error("Target page, context or browser has been closed"));
    const step = await runStep(browserSurface(page), "Click Save", "s", 1, planner([click("text=Save")]).fn);
    expect(step.status).toBe("fail");
    expect(step.driverError).toContain("click could not execute: Target page, context or browser has been closed");
  });

  // A step that names several checks was ended at the first, so "lands on the
  // Store editor, and the footer reads Local emulator mode" checked one thing.
  it("makes every check a step names, and reads a step that is not for the browser as one action", async () => {
    const { page } = fakePage();
    const checks = planner([{ action: "assert-text", value: "Store editor" }, { action: "assert-text", value: "Local emulator mode" }]);
    const checked = await runStep(browserSurface(page), "Lands on the Store editor; the footer reads Local emulator mode", "s", 4, checks.fn);
    expect(checked).toEqual({
      action: "assert-text; assert-text",
      outcome: 'asserted "Store editor" visible; asserted "Local emulator mode" visible',
      status: "ok",
    });
    expect(checks.fn).toHaveBeenCalledTimes(3);
    const skipped = await runStep(browserSurface(page), "Decides later", "s", 5, planner([{ action: "skip", reason: "a decision" }]).fn);
    expect(skipped.status).toBe("skipped");
    const nothing = await runStep(browserSurface(page), "Nothing", "s", 6, planner([{ action: "done" }]).fn);
    expect(nothing.driverError).toContain("before taking any action");
  });

  it("fails the step when the planner cannot answer", async () => {
    const { page } = fakePage();
    const fn = vi.fn(async () => { throw new Error("step planner timeout"); });
    const step = await runStep(browserSurface(page), "Click it", "s", 1, fn);
    expect(step).toEqual({ action: "(LLM step-planner failed)", outcome: "step planner timeout", status: "fail", driverError: "step planner: step planner timeout" });
  });
});

// `label=` and `placeholder=` look like Playwright selector engines and are
// not; the planner wrote `label=Store name` and the driver threw "Unknown
// engine". The real browser checks the forms it is taught, so a new form that
// Playwright cannot parse fails here, not in a build.
describe("locate", () => {
  it("resolves every selector form the planner is taught", async () => {
    const { chromium } = await import("playwright");
    let browser;
    try { browser = await chromium.launch(); } catch { return; /* no browser on this machine */ }
    try {
      const page = await browser.newPage();
      await page.setContent(`<label for="n">Store name</label><input id="n" placeholder="Your store name"><button>Save store</button><a href="#">Sign in</a><input data-testid="t">`);
      for (const selector of ["role=button[name=/Save/i]", "text=Sign in", "label=Store name", 'label="Store name"', "placeholder=Your store name", '[data-testid="t"]', 'input[name="email"], #n']) {
        expect(await locate(page, selector).count(), selector).toBeGreaterThan(0);
      }
      // Forms the planner writes without being taught them: a bare pattern
      // ("/Budget/i" timed out a fill on a field in plain view) and a pattern
      // after label=.
      await page.setContent(`<label for="b">Monthly cloud answer budget</label><input id="b">`);
      for (const selector of ["/Budget/i", "label=/budget/i", "/cloud answer/"]) {
        expect(await locate(page, selector).count(), selector).toBeGreaterThan(0);
      }
      await locate(page, "/Budget/i").first().fill("300", { timeout: 5_000 });
      expect(await page.inputValue("#b")).toBe("300");
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// One "Add as FAQ" link per row and a pattern that matched them all: the top
// row's was clicked and the owner's FAQ was saved with the wrong question.
describe("a click whose selector matches several elements", () => {
  it("clicks nothing and lists each one, and clicks the one a narrower selector names", async () => {
    const { chromium } = await import("playwright");
    let browser;
    try { browser = await chromium.launch(); } catch { return; /* no browser on this machine */ }
    try {
      const page = await browser.newPage();
      await page.setContent(`<ul>
        <li>Do you sell ashwagandha? <a href="#faq=ashwagandha">Add as FAQ</a></li>
        <li>Do you offer student discounts? <a href="#faq=student">Add as FAQ</a></li>
      </ul><button><span>Save</span></button><button style="display:none">Save</button>`);
      const vague = await executePlan(page, click("role=link[name=/Add as FAQ/i]"));
      expect(vague.status).toBe("ok");
      expect(vague.outcome).toContain("matches 2 elements, so nothing was clicked");
      expect(vague.outcome).toContain("-> #faq=student (in the row: Do you offer student discounts? Add as FAQ)");
      expect(page.url()).not.toContain("#faq");

      const exact = await executePlan(page, click('a[href="#faq=student"]'));
      expect(exact.outcome).toContain("clicked");
      expect(page.url()).toContain("#faq=student");
      // A hidden twin and a label inside its own button are one control.
      expect((await executePlan(page, click("text=Save"))).outcome).toContain("clicked text=Save");
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describe("pageTextAfter", () => {
  const pageWith = (text: string) => ({ $$eval: async () => ({ text, controls: [], links: [] }) }) as unknown as Parameters<typeof pageTextAfter>[0];

  it("is the page's visible text, one line per row, cut to what the judge reads", async () => {
    expect(await pageTextAfter(pageWith("Store editor\n\n  Store name is required  \nSave"))).toBe("Store editor | Store name is required | Save");
    const long = await pageTextAfter(pageWith("x".repeat(PAGE_AFTER_CHARS + 50)));
    expect(long).toHaveLength(PAGE_AFTER_CHARS + 1);
  });

  it("is empty when the page cannot be read", async () => {
    const broken = { $$eval: async () => { throw new Error("detached"); } } as unknown as Parameters<typeof pageTextAfter>[0];
    expect(await pageTextAfter(broken)).toBe("");
  });
});

// The planner named a path ("/demo/?sh_device_fail=1"); the browser takes only
// full URLs and the scenario died at step 1. A step testing a 500-character
// limit needs 501 characters; the planner, writing them out, typed 457.
describe("what the driver types and opens", () => {
  it("opens a path against the page it is on", () => {
    expect(absoluteUrl("/demo/?sh_device_fail=1", "http://127.0.0.1:5173/")).toBe("http://127.0.0.1:5173/demo/?sh_device_fail=1");
    expect(absoluteUrl("insights", "http://127.0.0.1:5173/dashboard/")).toBe("http://127.0.0.1:5173/dashboard/insights");
    expect(absoluteUrl("https://example.com/x", "http://127.0.0.1:5173/")).toBe("https://example.com/x");
  });

  it("types exactly the length asked for, and the value as written otherwise", () => {
    expect(fillText({ value: "a", valueLength: 501 })).toHaveLength(501);
    expect(fillText({ value: "ab", valueLength: 5 })).toBe("ababa");
    expect(fillText({ value: null, valueLength: 3 })).toBe("aaa");
    expect(fillText({ value: "Maria Lopez" })).toBe("Maria Lopez");
    expect(fillText({ value: "x", valueLength: -1 })).toBe("x");
  });
});

// Told to use only the page's links, the planner would not go back from the
// demo shop to the dashboard, which no link joins, and skipped three steps.
describe("the planner's view of where it has been", () => {
  it("lists every page the scenario has visited, so it can go back", async () => {
    let url = "http://127.0.0.1:5173/#/budget";
    const { page } = fakePage();
    (page as unknown as { url: () => string }).url = () => url;
    const seen: string[] = [];
    const plan = vi.fn(async (input: { snapshot: string }) => { seen.push(input.snapshot); return { action: "done" as const }; });
    await runStep(browserSurface(page), "Open the budget page", "s", 1, plan);
    url = "http://127.0.0.1:5173/demo/";
    await runStep(browserSurface(page), "Ask a question on the demo shop", "s", 2, plan);
    expect(seen[1]).toContain("pages already visited this scenario (navigate back to any of these): http://127.0.0.1:5173/#/budget | http://127.0.0.1:5173/demo/");
  });
});

// "Type the question and send it": the planner typed, said done, and the
// question was never sent (Shop Helper's question-log scenario, 2026-11-29).
describe("the scenario so far", () => {
  it("is what the planner is told was done before this step", async () => {
    const { page } = fakePage();
    const seen: Array<readonly string[] | undefined> = [];
    await runStep(browserSurface(page), "Enter 3 as the number of people", "s", 4, async ({ earlierSteps }) => {
      seen.push(earlierSteps);
      return { action: "done" };
    }, undefined, ["Step 2: Enter 10 as the bill total → fill → label=/Bill total/i"]);
    expect(seen[0]).toEqual(["Step 2: Enter 10 as the bill total → fill → label=/Bill total/i"]);
  });
});

describe("a step that types and then sends", () => {
  it("asks the planner once more for the send it left out", async () => {
    const { page, clicked } = fakePage();
    const asked: Array<readonly string[] | undefined> = [];
    const plans: StepActionPlan[] = [{ action: "fill", selector: "textarea", value: "Do you sell creatine?" }, { action: "done" }, click("role=button[name=/Send/i]"), { action: "done" }];
    const fn = vi.fn(async (input: { actionsTaken?: readonly string[] }) => { asked.push(input.actionsTaken); return plans.shift()!; });
    const step = await runStep(browserSurface(page), "Types 'Do you sell creatine?' and sends it", "s", 3, fn);
    expect(clicked).toEqual(["role=button[name=/Send/i]"]);
    expect(step.action).toBe("fill → textarea; click → role=button[name=/Send/i]");
    expect(asked[2]?.at(-1)).toContain("not done yet");
  });

  it("does not ask again for a step that only types, or a second time", () => {
    expect(endsBeforeItsSend("Types the store name", ["fill → label=Store name"])).toBe(false);
    expect(endsBeforeItsSend("Saves the store", ["click → role=button[name=/Save/i]"])).toBe(false);
    expect(endsBeforeItsSend("Fills in the name and saves", ["fill → label=Store name"])).toBe(true);
  });
});

// "Copied" shows for a moment; the page was read seconds later, after the
// planner's next answer, and a Copy that worked scored as one that did not.
// "Questions\n1" (a label and its number in two elements) matched nothing.
describe("what an action shows at once, and a check across elements", () => {
  it("records feedback that appears and goes, and passes a check split over two elements", async () => {
    expect(appeared("Copy\nYour snippet", "Copied\nYour snippet")).toBe("; the page then showed: Copied");
    expect(appeared("A\nB", "A\nB")).toBe("");

    const { chromium } = await import("playwright");
    let browser;
    try { browser = await chromium.launch(); } catch { return; /* no browser on this machine */ }
    try {
      const page = await browser.newPage();
      await page.setContent(`<button id="c" onclick="this.textContent='Copied'; setTimeout(() => this.textContent='Copy', 300)">Copy</button><dl><dt>Questions</dt><dd>1</dd></dl>`);
      const plans: StepActionPlan[] = [click("#c"), { action: "done" }];
      const step = await runStep(browserSurface(page), "Clicks Copy", "s", 4, async () => plans.shift()!);
      expect(step.outcome).toContain("the page then showed: Copied");

      const checks = planner([{ action: "assert-text", value: "Questions\n1" }]);
      const checked = await runStep(browserSurface(page), "Insights shows 1 question", "s", 5, checks.fn);
      expect(checked.status).toBe("ok");
    } finally {
      await browser.close();
    }
  }, 60_000);
});

// The judge opened every scenario at 1280 pixels, and a phone-width scenario
// ("The browser window is 360 pixels wide") scored a desktop layout.
describe("scenarioWindowWidth", () => {
  const s = (raw: string) => ({ raw, title: "t", steps: [] as string[] });
  it("reads a width the scenario states, and nothing else", () => {
    expect(scenarioWindowWidth(s("Context: The browser window is 360 pixels wide."))).toBe(360);
    expect(scenarioWindowWidth(s("Open it at 375px wide"))).toBe(375);
    expect(scenarioWindowWidth(s("a window with a width of 390 px"))).toBe(390);
    expect(scenarioWindowWidth(s("Prices over 500 pixels of text"))).toBeNull();
    expect(scenarioWindowWidth(s("No width here."))).toBeNull();
    expect(scenarioWindowWidth(s("100 px wide"))).toBeNull();
  });
});

// Typing "delete" in lower case keeps confirm disabled, which is what the step
// checks; clicking it waited 30 s, failed the step and ended the scenario.
describe("a click on a disabled control", () => {
  it("is recorded as disabled, at once, and the step goes on", async () => {
    const { chromium } = await import("playwright");
    let browser;
    try { browser = await chromium.launch(); } catch { return; /* no browser on this machine */ }
    try {
      const page = await browser.newPage();
      await page.setContent(`<button disabled>Delete every question</button>`);
      const started = Date.now();
      const plans: StepActionPlan[] = [click("role=button[name=/Delete every question/i]"), { action: "assert-text", value: "Delete every question" }, { action: "done" }];
      const step = await runStep(browserSurface(page), "Types delete in lower case; confirm stays disabled", "s", 6, async () => plans.shift()!);
      expect(step.status).toBe("ok");
      expect(step.outcome).toContain("is disabled, so it was not clicked");
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

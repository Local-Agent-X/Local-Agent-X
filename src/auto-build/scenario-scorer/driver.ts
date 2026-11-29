/**
 * Playwright driver for the scenario-scorer. Drives a headless chromium
 * through the scenario's steps, collects console errors + network
 * failures + a page snapshot at each step, returns the trace.
 *
 * Step execution is LLM-light: we don't ask the LLM "what's the next
 * action" per step (too expensive, too fragile). Instead, the driver
 * uses Playwright's built-in semantic locators (role, label, text) to
 * resolve each step's intent. For each scenario step:
 *
 *   1. Snapshot the page (URL + visible text + form fields).
 *   2. Ask the LLM: "scenario says X; given this page, what is the next
 *      action?" → returns a {action, selector, value?}, or "done".
 *   3. Execute the action via Playwright, and repeat from 1 until the step
 *      is done (a step can name several actions; runStep caps them).
 *   4. Capture errors + new state for the judge.
 *
 * Each planner call is small (a few KB in/out); a step costs one call per
 * action it names, plus the one that says it is done.
 *
 * Browser context isolation: each scorer run gets its own context (no
 * cookies, no localStorage shared across scenarios). Headless by default.
 */

import { type Locator, type Page, type Request } from "playwright";
import type { ParsedScenario, ScoreStep, ScoreStepStatus } from "./types.js";
import { chooseStepAction, type StepActionPlan } from "./step-planner.js";
import { openPageWithConsoleCapture } from "./smoke.js";
import { readVisiblePage } from "./page-reading.js";

const STEP_TIMEOUT_MS = 30_000;

export interface DriverTrace {
  steps: ScoreStep[];
  finalUrl: string;
  finalScreenshotBase64: string;
  /** A screenshot of the page once each step was done (JPEG, base64), by step
   *  index; "" where none could be taken. For the judge's visual criteria. */
  stepScreenshots: string[];
}

export interface DriverOptions {
  scenario: ParsedScenario;
  baseUrl: string;
  signal?: AbortSignal;
}

export async function driveScenario(opts: DriverOptions): Promise<DriverTrace> {
  let opened: Awaited<ReturnType<typeof openPageWithConsoleCapture>> | null = null;
  const stepResults: ScoreStep[] = [];
  const stepScreenshots: string[] = [];

  try {
    opened = await openPageWithConsoleCapture();
    const page = opened.page;
    const width = scenarioWindowWidth(opts.scenario);
    if (width) await page.setViewportSize({ width, height: width < 768 ? 800 : 900 }).catch(() => {});

    const stepConsoleErrors = new Map<number, string[]>();
    const stepNetworkFailures = new Map<number, string[]>();
    let currentStepIndex = 0;

    // The shared helper collects a flat error list; the scorer needs errors
    // bucketed per scenario step for the judge, so add a step-keyed listener
    // on the same page (opened.errors stays a superset we don't read here).
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const arr = stepConsoleErrors.get(currentStepIndex) || [];
        arr.push(msg.text().slice(0, 200));
        stepConsoleErrors.set(currentStepIndex, arr);
      }
    });
    page.on("requestfailed", (req: Request) => {
      const arr = stepNetworkFailures.get(currentStepIndex) || [];
      arr.push(`${req.method()} ${req.url().slice(0, 120)} — ${req.failure()?.errorText}`);
      stepNetworkFailures.set(currentStepIndex, arr);
    });
    page.on("response", (res) => {
      if (res.status() >= 400) {
        const arr = stepNetworkFailures.get(currentStepIndex) || [];
        arr.push(`${res.status()} ${res.request().method()} ${res.url().slice(0, 120)}`);
        stepNetworkFailures.set(currentStepIndex, arr);
      }
    });

    await page.goto(opts.baseUrl, { waitUntil: "domcontentloaded", timeout: STEP_TIMEOUT_MS });

    for (let i = 0; i < opts.scenario.steps.length; i++) {
      if (opts.signal?.aborted) break;
      currentStepIndex = i + 1;
      const stepText = opts.scenario.steps[i];

      const ran = await runStep(page, stepText, opts.scenario.title, currentStepIndex);
      const pageAfter = await pageTextAfter(page);
      stepScreenshots.push(await page.screenshot({ type: "jpeg", quality: 60, fullPage: false }).then((b) => b.toString("base64"), () => ""));
      stepResults.push({
        index: currentStepIndex, text: stepText,
        ...ran,
        ...(pageAfter ? { pageAfter } : {}),
        consoleErrors: stepConsoleErrors.get(currentStepIndex) || [],
        networkFailures: stepNetworkFailures.get(currentStepIndex) || [],
      });

      if (ran.status === "fail") break; // halt scenario on a hard failure
    }

    const finalScreenshot = await page.screenshot({ type: "png", fullPage: false }).catch(() => Buffer.alloc(0));
    return {
      steps: stepResults,
      finalUrl: page.url(),
      finalScreenshotBase64: finalScreenshot.toString("base64"),
      stepScreenshots,
    };
  } finally {
    if (opened) await opened.close();
  }
}

/** The most actions one scenario step may take. A step names a few ("click
 *  Sign in, choose the account, then save"); a planner that never says done
 *  stops here. */
export const MAX_ACTIONS_PER_STEP = 6;

/**
 * One scenario step, as many actions as it names: the planner is asked for the
 * next action against a fresh snapshot until it says the step is done. The
 * driver used to take exactly one action per step, so a step of three clicks
 * stopped after the first and the scenario failed on an app that worked
 * (Shop Helper's owner sign-in, 2026-11-29).
 */
export async function runStep(
  page: Page, stepText: string, scenarioContext: string, stepNumber: number,
  plan: typeof chooseStepAction = chooseStepAction,
): Promise<{ action: string; outcome: string; status: ScoreStepStatus }> {
  const actions: string[] = [];
  const outcomes: string[] = [];
  let status: ScoreStepStatus = "ok";
  let reminded = false;
  for (let n = 0; n < MAX_ACTIONS_PER_STEP; n++) {
    let next: StepActionPlan;
    try {
      const snapshot = await takeSnapshot(page);
      const taken = actions.map((a, i) => `${a}: ${outcomes[i]}`);
      next = await plan({ stepText, snapshot, scenarioContext, stepNumber, actionsTaken: taken });
      // "Type the question and send it": the planner typed, said done, and
      // the question was never sent; twice in one phase (Shop Helper,
      // 2026-11-29). A step that names a send, save or submit after a fill
      // is asked once more for it.
      if (next.action === "done" && !reminded && endsBeforeItsSend(stepText, actions)) {
        reminded = true;
        next = await plan({ stepText, snapshot, scenarioContext, stepNumber, actionsTaken: [...taken, "(not done yet: the step also says to send, save or submit what was typed; take that action now)"] });
      }
    } catch (e) {
      return { action: [...actions, "(LLM step-planner failed)"].join("; "), outcome: [...outcomes, (e as Error).message].join("; "), status: "fail" };
    }
    if (next.action === "done") {
      if (actions.length === 0) return { action: "done", outcome: "the planner found nothing to do", status: "skipped" };
      break;
    }
    const before = next.action === "click" || next.action === "fill" ? (await readVisiblePage(page)).text : null;
    const ran = await executePlan(page, next);
    actions.push(next.action + (next.selector ? ` → ${next.selector}` : ""));
    outcomes.push(before === null || ran.status === "fail" ? ran.outcome : `${ran.outcome}${appeared(before, (await readVisiblePage(page)).text)}`);
    if (ran.status === "fail") return { action: actions.join("; "), outcome: outcomes.join("; "), status: "fail" };
    if (ran.status === "warn") status = "warn";
    // A step that is not driveable is one action on its own. A check is not:
    // a step can name several ("the editor shows, and the footer reads X"),
    // and ending the step at the first left the rest unverified.
    if (next.action === "skip") {
      if (actions.length === 1) status = ran.status;
      break;
    }
  }
  return { action: actions.join("; "), outcome: outcomes.join("; "), status };
}

/** How much of the page's text the judge reads per step. */
export const PAGE_AFTER_CHARS = 1500;

/**
 * The page's visible text once a step is done, for the judge. Without it the
 * judge read only "clicked Save; now at <url>": the validation messages, the
 * "Saved" confirmation, the values after a reload and the empty Insights page
 * of an app that showed all of them never reached it, and a scenario stuck at
 * 5/10 whatever the app did (Shop Helper, 2026-11-29).
 */
export async function pageTextAfter(page: Pick<Page, "$$eval">): Promise<string> {
  const { text } = await readVisiblePage(page);
  const flat = text.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " | ").trim();
  return flat.length > PAGE_AFTER_CHARS ? `${flat.slice(0, PAGE_AFTER_CHARS)}…` : flat;
}

/**
 * The browser width a scenario states ("The browser window is 360 pixels
 * wide", "at 375px wide", "a 390 px wide window"). The judge always opened at
 * 1280 pixels, so a phone-width scenario scored a desktop layout and failed an
 * app that met it (Shop Helper's scenario 13, 2026-11-29). Null when none is
 * stated; widths outside 240-3840 are not a window.
 */
export function scenarioWindowWidth(scenario: Pick<ParsedScenario, "raw" | "steps" | "title">): number | null {
  const text = [scenario.raw, scenario.title, ...scenario.steps].join("\n");
  const m = /(\d{3,4})\s*(?:px|pixels?)\s*(?:wide|width)\b/i.exec(text) ?? /\bwidth\s*(?:of|:)?\s*(\d{3,4})\s*(?:px|pixels?)\b/i.exec(text);
  const width = m ? Number(m[1]) : NaN;
  return width >= 240 && width <= 3840 ? width : null;
}

/** The step names a send, save or submit, and its last action typed something. */
export function endsBeforeItsSend(stepText: string, actions: readonly string[]): boolean {
  const last = actions[actions.length - 1] ?? "";
  return last.startsWith("fill") && /\b(send|sends|sent|save|saves|saved|submit|submits|press(es)? enter|enters|add|adds|asks?|asked|posts?|search(es)?)\b/i.test(stepText);
}

/** Text with its spacing set aside, for a containment check. */
function flatText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * What an action made appear on the page, read at once: feedback that shows
 * for a moment ("Copied", "Saved") was gone by the time the page was read
 * after the planner's next answer, seconds later, and a Copy that worked
 * scored as one that did not (Shop Helper, 2026-11-29).
 */
export function appeared(before: string, after: string): string {
  const had = new Set(before.split(/\n/).map((l) => l.trim()).filter(Boolean));
  const fresh = after.split(/\n/).map((l) => l.trim()).filter((l) => l && !had.has(l));
  if (fresh.length === 0) return "";
  const said = fresh.join(" | ");
  return `; the page then showed: ${said.length > 300 ? `${said.slice(0, 300)}…` : said}`;
}

/** The pages a scenario's browser has been on, oldest first: one page per scenario run. */
const visitedByPage = new WeakMap<object, string[]>();

async function takeSnapshot(page: Page): Promise<string> {
  const url = page.url();
  const visited = visitedByPage.get(page) ?? [];
  if (url && url !== "about:blank" && !visited.includes(url)) visited.push(url);
  visitedByPage.set(page, visited);
  const title = await page.title().catch(() => "");
  const { text: visibleText, controls, links } = await readVisiblePage(page);
  return [
    `url: ${url}`,
    `title: ${title}`,
    `visible-text (truncated): ${visibleText.slice(0, 2000)}`,
    `form-fields: ${controls.join(" | ")}`,
    `links (text -> where it goes): ${links.join(" | ") || "(none)"}`,
    // A scenario moves between parts of an app with no link between them
    // (the dashboard and the demo shop): told to use only links, the planner
    // would not go back to the dashboard and skipped three steps (2026-11-29).
    `pages already visited this scenario (navigate back to any of these): ${visited.join(" | ") || "(none)"}`,
  ].join("\n");
}

/**
 * The element a planner's selector names. `label=` and `placeholder=` read
 * like Playwright selector engines and are not: the planner was taught
 * `label=Email`, wrote `label=Store name`, and the driver threw "Unknown
 * engine" at step 6 of a scenario on an app that worked (Shop Helper,
 * 2026-11-29). They go through getByLabel and getByPlaceholder instead.
 */
export function locate(page: Page, selector: string): Locator {
  const trimmed = selector.trim();
  // A bare pattern ("/Budget/i") is no selector Playwright knows: as CSS it
  // matched nothing and a fill timed out on a field in plain view (Shop
  // Helper's budget scenario, 2026-11-29). Read it as the field's label,
  // placeholder or text.
  const bare = asPattern(trimmed);
  if (bare) return page.getByLabel(bare).or(page.getByPlaceholder(bare)).or(page.getByText(bare));
  const m = /^(label|placeholder)=(.+)$/s.exec(trimmed);
  if (!m) return page.locator(selector);
  const raw = m[2].trim();
  const text = asPattern(raw) ?? raw.replace(/^(["'])(.*)\1$/s, "$2");
  return m[1] === "label" ? page.getByLabel(text) : page.getByPlaceholder(text);
}

/** `/source/flags` as a RegExp; null for anything else or an invalid pattern. */
function asPattern(text: string): RegExp | null {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(text);
  if (!m) return null;
  try { return new RegExp(m[1], m[2]); } catch { return null; }
}

/**
 * A URL the planner gave, made absolute against the page the driver is on. A
 * scenario names paths ("open /demo/?sh_device_fail=1"), the browser takes
 * only full URLs, and the first step of a scenario threw "Cannot navigate to
 * invalid URL" so nothing after it ran (Shop Helper, 2026-11-29).
 */
export function absoluteUrl(value: string, current: string): string {
  try { return new URL(value, current).href; } catch { return value; /* not a URL relative to this page either: let the browser say so */ }
}

/** The most characters a fill may ask for by length. */
const MAX_FILL_LENGTH = 20_000;

/**
 * The text a fill types: the value as written, or, when the planner asked for
 * a length, the value (or "a") repeated to exactly that many characters. A
 * step that tests a 500-character limit needs 501 characters, and a model
 * asked to write them out miscounted (457) and then ran out of time.
 */
export function fillText(plan: Pick<StepActionPlan, "value" | "valueLength">): string {
  const length = plan.valueLength;
  if (length === undefined || !Number.isInteger(length) || length < 0) return plan.value || "";
  const unit = plan.value || "a";
  return unit.repeat(Math.ceil(Math.min(length, MAX_FILL_LENGTH) / unit.length)).slice(0, Math.min(length, MAX_FILL_LENGTH));
}

async function executePlan(page: Page, plan: StepActionPlan): Promise<{ outcome: string; status: ScoreStepStatus }> {
  try {
    switch (plan.action) {
      case "click": {
        if (!plan.selector) return { outcome: "skipped (no selector)", status: "skipped" };
        await locate(page, plan.selector).first().click({ timeout: STEP_TIMEOUT_MS });
        await page.waitForLoadState("domcontentloaded", { timeout: STEP_TIMEOUT_MS }).catch(() => {});
        return { outcome: `clicked ${plan.selector}; now at ${page.url()}`, status: "ok" };
      }
      case "fill": {
        if (!plan.selector) return { outcome: "skipped (no selector)", status: "skipped" };
        const text = fillText(plan);
        await locate(page, plan.selector).first().fill(text, { timeout: STEP_TIMEOUT_MS });
        return { outcome: `filled ${plan.selector} with value of length ${text.length}`, status: "ok" };
      }
      case "navigate": {
        if (!plan.value) return { outcome: "skipped (no url)", status: "skipped" };
        const url = absoluteUrl(plan.value, page.url());
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: STEP_TIMEOUT_MS });
        return { outcome: `navigated to ${url}`, status: "ok" };
      }
      case "assert-text": {
        if (!plan.value) return { outcome: "skipped (no text)", status: "skipped" };
        // Visible as one element's text, or anywhere in the page's text with
        // its spacing set aside: "Questions\n1" (a label and its number in two
        // elements) matched no element, on a page that showed it (2026-11-29).
        const found = await page.getByText(plan.value, { exact: false }).first().isVisible().catch(() => false)
          || flatText((await readVisiblePage(page)).text).includes(flatText(plan.value));
        return found
          ? { outcome: `asserted "${plan.value.slice(0, 60)}" visible`, status: "ok" }
          : { outcome: `assertion failed: "${plan.value.slice(0, 60)}" not visible`, status: "fail" };
      }
      case "skip":
        return { outcome: plan.reason || "step deemed not driveable", status: "skipped" };
      default:
        return { outcome: `unknown action ${plan.action}`, status: "warn" };
    }
  } catch (e) {
    return { outcome: `action threw: ${(e as Error).message.slice(0, 200)}`, status: "fail" };
  }
}

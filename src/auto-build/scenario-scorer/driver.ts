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

import { type Page, type Request } from "playwright";
import type { ParsedScenario, ScoreStep, ScoreStepStatus, StepExecution } from "./types.js";
import { chooseStepAction, type StepActionPlan } from "./step-planner.js";
import { openPageWithConsoleCapture } from "./smoke.js";
import { readVisiblePage } from "./page-reading.js";
import { appeared, executePlan, STEP_TIMEOUT_MS } from "./step-actions.js";
import { contextSetupText, SETUP_STEP_INDEX } from "./context-setup.js";
import { readStorage } from "./browser-storage.js";

// The actions a step takes are carried out in step-actions.ts.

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

/** What a step's actions are taken on: the judge's browser page here, an
 *  Android screen in android-driver.ts. runStep reads the app through it. */
export interface StepSurface {
  /** What the planner reads to choose the next action. */
  snapshot(): Promise<string>;
  /** The text on view, to tell what an action made appear. */
  visibleText(): Promise<string>;
  execute(plan: StepActionPlan): Promise<StepExecution>;
  /** The most actions one step may take here; MAX_ACTIONS_PER_STEP when unset. */
  maxActions?: number;
}

export function browserSurface(page: Page): StepSurface {
  return {
    snapshot: () => takeSnapshot(page),
    visibleText: async () => (await readVisiblePage(page)).text,
    execute: (plan) => executePlan(page, plan),
  };
}

export async function driveScenario(opts: DriverOptions): Promise<DriverTrace> {
  let opened: Awaited<ReturnType<typeof openPageWithConsoleCapture>> | null = null;
  const stepResults: ScoreStep[] = [];
  const stepScreenshots: string[] = [];
  const closePage = () => { void opened?.page.close().catch(() => {}); };

  try {
    opened = await openPageWithConsoleCapture();
    opts.signal?.throwIfAborted();
    const page = opened.page;
    opts.signal?.addEventListener("abort", closePage, { once: true });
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

    const setup = await runContextSetup(browserSurface(page), opts.scenario, chooseStepAction, opts.signal);
    if (setup) {
      const pageAfter = await pageTextAfter(page);
      const storageAfter = await readStorage(page);
      stepScreenshots.push(await page.screenshot({ type: "jpeg", quality: 60, fullPage: false }).then((b) => b.toString("base64"), () => ""));
      stepResults.push({ ...setup, ...(pageAfter ? { pageAfter } : {}), ...(storageAfter ? { storageAfter } : {}), consoleErrors: stepConsoleErrors.get(SETUP_STEP_INDEX) || [], networkFailures: stepNetworkFailures.get(SETUP_STEP_INDEX) || [] });
    }

    for (let i = 0; i < opts.scenario.steps.length && setup?.status !== "fail" && setup?.status !== "skipped"; i++) {
      if (opts.signal?.aborted) break;
      currentStepIndex = i + 1;
      const stepText = opts.scenario.steps[i];

      const earlier = stepResults.map((r) => `Step ${r.index}: ${r.text} → ${r.action}`);
      const ran = await runStep(browserSurface(page), stepText, opts.scenario.title, currentStepIndex, chooseStepAction, opts.signal, earlier);
      const pageAfter = await pageTextAfter(page);
      const storageAfter = await readStorage(page);
      stepScreenshots.push(await page.screenshot({ type: "jpeg", quality: 60, fullPage: false }).then((b) => b.toString("base64"), () => ""));
      stepResults.push({
        index: currentStepIndex, text: stepText,
        ...ran,
        ...(pageAfter ? { pageAfter } : {}),
        ...(storageAfter ? { storageAfter } : {}),
        consoleErrors: stepConsoleErrors.get(currentStepIndex) || [],
        networkFailures: stepNetworkFailures.get(currentStepIndex) || [],
      });

      if (ran.status === "fail") break; // halt scenario on a hard failure
    }

    opts.signal?.throwIfAborted();
    const finalScreenshot = await page.screenshot({ type: "png", fullPage: false }).catch(() => Buffer.alloc(0));
    return {
      steps: stepResults,
      finalUrl: page.url(),
      finalScreenshotBase64: finalScreenshot.toString("base64"),
      stepScreenshots,
    };
  } finally {
    opts.signal?.removeEventListener("abort", closePage);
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
  surface: StepSurface, stepText: string, scenarioContext: string, stepNumber: number,
  plan: typeof chooseStepAction = chooseStepAction,
  signal?: AbortSignal,
  earlierSteps: readonly string[] = [],
  /** The judge's setup (context-setup.ts) may find the app already as its
   *  scenario starts: no action taken is then done, not a planner failure. */
  opts: { mayTakeNoAction?: boolean } = {},
): Promise<StepExecution & { action: string }> {
  const actions: string[] = [];
  const outcomes: string[] = [];
  let status: ScoreStepStatus = "ok";
  let reminded = false;
  let finished = false;
  for (let n = 0; n < (surface.maxActions ?? MAX_ACTIONS_PER_STEP); n++) {
    signal?.throwIfAborted();
    let next: StepActionPlan;
    try {
      const snapshot = await surface.snapshot();
      const taken = actions.map((a, i) => `${a}: ${outcomes[i]}`);
      next = await plan({ stepText, snapshot, scenarioContext, stepNumber, actionsTaken: taken, earlierSteps, signal });
      // "Type the question and send it": the planner typed, said done, and
      // the question was never sent; twice in one phase (Shop Helper,
      // 2026-11-29). A step that names a send, save or submit after a fill
      // is asked once more for it.
      if (next.action === "done" && !reminded && endsBeforeItsSend(stepText, actions)) {
        reminded = true;
        next = await plan({ stepText, snapshot, scenarioContext, stepNumber, signal, earlierSteps, actionsTaken: [...taken, "(not done yet: the step also says to send, save or submit what was typed; take that action now)"] });
      }
    } catch (e) {
      const message = (e as Error).message;
      return { action: [...actions, "(LLM step-planner failed)"].join("; "), outcome: [...outcomes, message].join("; "), status: "fail", driverError: `step planner: ${message}` };
    }
    if (next.action === "done") {
      if (actions.length === 0 && opts.mayTakeNoAction) return { action: "done", outcome: "nothing to set up: the app already matched", status: "ok" };
      if (actions.length === 0) return { action: "done", outcome: "the planner found nothing to do", status: "fail", driverError: "planner ended a step before taking any action" };
      finished = true;
      break;
    }
    // Saved data is written before step 1 only: a step's job is what the person does.
    if (next.action === "set-storage" && stepNumber !== SETUP_STEP_INDEX) {
      actions.push("set-storage (refused)");
      outcomes.push("set-storage is for the setup before step 1; nothing was written");
      continue;
    }
    const before = next.action === "click" || next.action === "fill" ? await surface.visibleText() : null;
    const ran = await surface.execute(next);
    actions.push(next.action + (next.selector ? ` → ${next.selector}` : ""));
    outcomes.push(before === null || ran.status === "fail" ? ran.outcome : `${ran.outcome}${appeared(before, await surface.visibleText())}`);
    if (ran.status === "fail") return { ...ran, action: actions.join("; "), outcome: outcomes.join("; ") };
    if (ran.status === "warn") status = "warn";
    // A step that is not driveable is one action on its own. A check is not:
    // a step can name several ("the editor shows, and the footer reads X"),
    // and ending the step at the first left the rest unverified. An action the
    // surface cannot take (set-storage on a phone) ends it the same way.
    if (next.action === "skip" || ran.status === "skipped") {
      if (actions.length === 1) status = ran.status;
      finished = true;
      break;
    }
  }
  // The limit is reached only when every action succeeded (a failed one
  // returns above): the app did each thing asked of it, and only the planner
  // never said the step was done. That is no failure of the app; the outcomes,
  // with this note, go to the judge, who reads the page.
  if (!finished) return { action: actions.join("; "), outcome: `${outcomes.join("; ")}; the planner took ${actions.length} actions without calling the step done`, status };
  return { action: actions.join("; "), outcome: outcomes.join("; "), status };
}

/**
 * Take the setup on the surface, or null when the scenario states no Context.
 * A Context that names nothing in the app is no failure: the planner takes no
 * action and the setup is recorded as done with nothing to set up. One the
 * judge cannot reach comes back skipped, and no step is taken after it.
 */
export async function runContextSetup(
  surface: StepSurface, scenario: Pick<ParsedScenario, "context" | "title">,
  plan: typeof chooseStepAction = chooseStepAction, signal?: AbortSignal,
): Promise<Omit<ScoreStep, "consoleErrors" | "networkFailures" | "pageAfter"> | null> {
  const text = contextSetupText(scenario.context);
  if (!text) return null;
  const ran = await runStep(surface, text, scenario.title, SETUP_STEP_INDEX, plan, signal, [], { mayTakeNoAction: true });
  return { index: SETUP_STEP_INDEX, text: `Setup: ${scenario.context.trim()}`, ...ran };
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
  return pageAfterText((await readVisiblePage(page)).text);
}

/** A screen's text as the judge reads it per step: one line, cut to PAGE_AFTER_CHARS. */
export function pageAfterText(text: string): string {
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
    `browser storage (localStorage): ${(await readStorage(page)) || "(empty)"}`,
    // A scenario moves between parts of an app with no link between them
    // (the dashboard and the demo shop): told to use only links, the planner
    // would not go back to the dashboard and skipped three steps (2026-11-29).
    `pages already visited this scenario (navigate back to any of these): ${visited.join(" | ") || "(none)"}`,
  ].join("\n");
}

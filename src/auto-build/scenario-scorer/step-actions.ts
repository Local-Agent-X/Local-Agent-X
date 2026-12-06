/**
 * One planned action carried out in the judge's browser (step-planner.ts
 * chooses it, driver.ts runStep asks for it): finding the element a selector
 * names, typing, opening a page, checking text, and what an action made
 * appear. Split from the driver, which walks a scenario's steps.
 */
import { type Locator, type Page } from "playwright";
import type { StepExecution } from "./types.js";
import type { StepActionPlan } from "./step-planner.js";
import { readVisiblePage } from "./page-reading.js";

export const STEP_TIMEOUT_MS = 30_000;

/** Text with its spacing set aside, for a containment check. */
export function flatText(text: string): string {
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

/** The most matches an ambiguous click lists back to the planner. */
const MAX_LISTED_MATCHES = 8;

/**
 * The elements on view a click selector matches, one line each (its text,
 * where a link goes, the row it sits in), when it matches more than one; null
 * when it names one element or cannot be read. The click took the first match:
 * the planner, taught `role=link[name=/…/i]`, wrote one pattern for every row's
 * "Add as FAQ" link, the top row's was clicked, and the owner's FAQ was saved
 * with the wrong question in two judgings of an app that linked each row
 * right (Shop Helper's Insights scenario, 2026-11-29).
 */
export async function ambiguousMatches(target: Locator): Promise<string[] | null> {
  const lines = await Promise.resolve().then(() => target.evaluateAll((els) => {
    // Browser-side types, kept to what is read: the Node build has no DOM lib.
    interface El {
      innerText?: string;
      getAttribute(name: string): string | null;
      getBoundingClientRect(): { width: number; height: number };
      contains(other: El): boolean;
      closest(selector: string): El | null;
    }
    const flat = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
    const shown = (els as unknown as El[]).filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    // A match inside another match is the same control (a label's text in its button).
    const outer = shown.filter((e) => !shown.some((o) => o !== e && o.contains(e)));
    return outer.map((e) => {
      const text = flat(e.innerText) || flat(e.getAttribute("aria-label"));
      const href = e.getAttribute("href");
      const row = flat(e.closest("li, tr, article, [role=listitem], [role=row]")?.innerText);
      return [text.slice(0, 80), href ? `-> ${href.slice(0, 120)}` : "", row && row !== text ? `(in the row: ${row.slice(0, 100)})` : ""].filter(Boolean).join(" ");
    });
  })).catch(() => null); // unreadable: the click goes ahead as before
  return lines && lines.length > 1 ? lines : null;
}

export async function executePlan(page: Page, plan: StepActionPlan): Promise<StepExecution> {
  try {
    switch (plan.action) {
      case "click": {
        if (!plan.selector) return { outcome: "missing click selector", status: "fail", driverError: "missing click selector" };
        const all = locate(page, plan.selector);
        const several = await ambiguousMatches(all);
        if (several) {
          const listed = several.slice(0, MAX_LISTED_MATCHES).map((m, i) => `  ${i + 1}. ${m}`).join("\n");
          return {
            outcome: `${plan.selector} matches ${several.length} elements, so nothing was clicked; name the one the step means (its full name, or its link's target):\n${listed}`,
            status: "ok",
          };
        }
        const target = all.first();
        // A disabled control is often what the step checks ("typing 'delete'
        // in lower case leaves confirm disabled"). Clicking it waited 30 s,
        // failed the step and ended the scenario on an app doing what it
        // should (Shop Helper, 2026-11-29). It is an observation, not a failure.
        if (await target.isDisabled({ timeout: 3_000 }).catch(() => false)) {
          return { outcome: `${plan.selector} is disabled, so it was not clicked`, status: "ok" };
        }
        await target.click({ timeout: STEP_TIMEOUT_MS });
        await page.waitForLoadState("domcontentloaded", { timeout: STEP_TIMEOUT_MS }).catch(() => {});
        return { outcome: `clicked ${plan.selector}; now at ${page.url()}`, status: "ok" };
      }
      case "fill": {
        if (!plan.selector) return { outcome: "missing fill selector", status: "fail", driverError: "missing fill selector" };
        const text = fillText(plan);
        await locate(page, plan.selector).first().fill(text, { timeout: STEP_TIMEOUT_MS });
        return { outcome: `filled ${plan.selector} with value of length ${text.length}`, status: "ok" };
      }
      case "navigate": {
        if (!plan.value) return { outcome: "missing navigation URL", status: "fail", driverError: "missing navigation URL" };
        const url = absoluteUrl(plan.value, page.url());
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: STEP_TIMEOUT_MS });
        return { outcome: `navigated to ${url}`, status: "ok" };
      }
      case "assert-text": {
        if (!plan.value) return { outcome: "missing assertion text", status: "fail", driverError: "missing assertion text" };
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
    const message = (e as Error).message.slice(0, 200);
    if (appAnswered(e)) return { outcome: `${plan.action} failed: ${message}`, status: "fail" };
    return { outcome: `action threw: ${message}`, status: "fail", driverError: `${plan.action} could not execute: ${message}` };
  }
}

/**
 * Whether a thrown action is the app's answer rather than the harness
 * breaking. A wait that ran out (the element a step names never appeared or
 * never became usable) and a page the app would not serve are what a missing
 * feature looks like: the scenario fails and is judged. Only the browser
 * itself breaking (page or context closed, a selector the planner wrote
 * wrong) leaves it unjudged. Counting a timed-out click as unjudged let a
 * chunk whose app had no such button land with its scenario "unverified".
 */
export function appAnswered(e: unknown): boolean {
  // By name: importing playwright's error class here loads playwright for
  // every module that reaches this one (smoke-import.test.ts).
  if (e instanceof Error && e.name === "TimeoutError") return true;
  const message = e instanceof Error ? e.message : String(e);
  return /\bnet::ERR_|\bNS_ERROR_|Timeout \d+ms exceeded/.test(message);
}

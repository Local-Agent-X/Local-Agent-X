/**
 * Shared headless-smoke primitive for the scenario-scorer subsystem.
 *
 * "Open a URL in headless chromium, collect console + page errors, and decide
 * whether the page actually rendered anything" is needed in two places:
 *   - driver.ts drives a scenario step-by-step (this owns the per-step console
 *     bucketing).
 *   - the chunk-review build-exec gate loads a built artifact once and asks
 *     the single question "did it load clean and mount?".
 *
 * Both used to be (or would have been) separate chromium.launch + page.on
 * ("console") blocks that drift. This module is the one place that owns the
 * browser lifecycle + the "did it mount" heuristic. driver.ts composes the
 * lower-level {@link openPageWithConsoleCapture}; the gate uses the one-shot
 * {@link smokeUrl}.
 */

import type { Browser, BrowserContext, Page, ConsoleMessage, Route } from "playwright";
import { sendRefusal } from "../../net/egress-send.js";
import { egressSessionId } from "../../net/egress-scope.js";
import { REQUEST_BODY_HEAD_CAP } from "../../net/request-body-head.js";

export interface OpenedPage {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  /** Console errors + uncaught page errors, in arrival order. */
  errors: string[];
  /** Uncaught page errors ONLY (subset of `errors`) — the hard signal a
   *  framework-tier gate keys on while tolerating dev-server console noise. */
  pageErrors: string[];
  close: () => Promise<void>;
}

/**
 * An agent-built app runs here unattended, so every request it makes is judged
 * on what it carries before it leaves (src/net/egress-send.ts): the session's
 * canary, bytes from a sensitive source the session read, a stored secret's
 * value. Routing happens before TLS, so HTTPS is judged too. A refusal aborts
 * that one request and is reported as a page error, so the gate fails with the
 * reason instead of passing an app that tried to send it.
 */
async function judgeAppRequest(route: Route, sessionId: string, errors: string[], pageErrors: string[]): Promise<void> {
  const request = route.request();
  const url = request.url();
  if (url.startsWith("data:") || url.startsWith("blob:")) return route.continue();
  const body = request.postDataBuffer();
  const text = body ? `${url}\n${body.subarray(0, REQUEST_BODY_HEAD_CAP).toString("utf8")}` : url.slice(0, REQUEST_BODY_HEAD_CAP);
  let host = "a local file";
  try { host = new URL(url).host || host; } catch { /* the browser only routes parseable URLs */ }
  const refused = sendRefusal(sessionId, text, `the app's request to ${host}`);
  if (!refused) return route.continue();
  const entry = `egress blocked: ${refused.slice(0, 200)}`;
  errors.push(entry);
  pageErrors.push(entry);
  return route.abort("blockedbyclient");
}

/**
 * Launch headless chromium, open a page, and wire console-error + pageerror
 * capture into the returned `errors` array. Caller owns navigation and MUST
 * call `close()` (a finally block). Kept low-level so driver.ts can layer its
 * per-step bucketing on top via the same page object. `sessionId` is the
 * session the app was built in, whose taint and canary its requests are
 * judged against; absent, the running tool call's, else stored secrets only.
 */
export async function openPageWithConsoleCapture(sessionId?: string): Promise<OpenedPage> {
  const errors: string[] = [];
  const pageErrors: string[] = [];
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  // Clipboard access, as a visitor's own browser gives a page they clicked
  // Copy on: without it the app's Copy button failed in the judge's browser
  // and a working "Copied" read as a failure (Shop Helper, 2026-11-29).
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ["clipboard-read", "clipboard-write"] });
  const judgedSession = sessionId ?? egressSessionId() ?? "";
  await context.route("**/*", (route) => judgeAppRequest(route, judgedSession, errors, pageErrors));
  const page = await context.newPage();
  page.on("console", (msg: ConsoleMessage) => {
    if (msg.type() === "error") errors.push(msg.text().slice(0, 200));
  });
  page.on("pageerror", (err) => {
    const entry = `pageerror: ${err.message.slice(0, 200)}`;
    errors.push(entry);
    pageErrors.push(entry);
  });

  const close = async () => {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  };
  return { browser, context, page, errors, pageErrors, close };
}

/**
 * Is a real mount point present AND carrying content? A game paints a sized
 * canvas; a framework app fills #root/#app/main; a plain page renders body
 * content. Runs inside Playwright's browser context via a selector-scoped
 * $$eval so the callback stays browser-typed (no DOM lib in the Node build).
 */
export async function pageMounted(page: Page): Promise<boolean> {
  return page.$$eval(
    "canvas, #root, #app, main, [data-root], body",
    (els) => {
      const nodes = els as unknown as Array<{
        tagName: string; width?: number; height?: number;
        childElementCount: number; textContent: string | null; innerText?: string;
      }>;
      for (const el of nodes) {
        const tag = el.tagName.toLowerCase();
        if (tag === "canvas") {
          if ((el.width || 0) > 0 && (el.height || 0) > 0) return true;
          continue;
        }
        // Rendered text, not textContent: a script's source is not something
        // the page shows, and a page that shows one short heading is not blank
        // (a body of "<h1>Pillbox</h1>" read as an empty page and its chunk
        // could never land; the engine's end-to-end test, 2026-11-25).
        if (tag === "body") {
          if (el.childElementCount > 1 || (el.innerText || "").trim().length > 0) return true;
          continue;
        }
        if (el.childElementCount > 0 || (el.textContent || "").trim().length > 0) return true;
      }
      return false;
    },
  ).catch(() => false);
}

export interface SmokeResult {
  consoleErrors: string[];
  /** Uncaught page errors ONLY (subset of consoleErrors). */
  pageErrors: string[];
  /** True when a root/canvas node mounted with content. */
  rootMounted: boolean;
  /** Set when navigation itself failed (page never opened). */
  loadError?: string;
  /** Set when a screenshot was requested AND captured. */
  screenshotPath?: string;
  /** Present when `interact` was requested AND the initial load was clean. */
  interaction?: SmokeInteraction;
}

/**
 * Second smoke phase: click the page's primary action and re-observe. A page
 * whose breakage hides behind its Start button passes the load-time checks —
 * this phase is what walks through that door.
 */
export interface SmokeInteraction {
  /** False when no clickable primary action existed (a static page is not a failure). */
  clicked: boolean;
  /** Console + page errors that arrived AFTER the click only. */
  consoleErrors: string[];
  /** Uncaught page errors that arrived AFTER the click only (subset of consoleErrors). */
  pageErrors: string[];
  rootMounted: boolean;
  /** Set when a post-interaction screenshot was requested AND captured. */
  screenshotPath?: string;
}

export interface SmokeOptions {
  /** Capture a PNG of the settled page to this path (Playwright creates the
   *  directory). Best-effort — a capture failure never fails the smoke. */
  screenshotPath?: string;
  /** After a CLEAN initial load, click the primary action (semantic button
   *  role — <button>, [role=button], input[type=submit|button]), wait a beat
   *  for rAF/canvas paint, and re-observe. Skipped when the initial load
   *  already failed — phase 2 evidence would just repeat phase 1's. */
  interact?: { screenshotPath?: string };
  /** The session the app was built in (openPageWithConsoleCapture). */
  sessionId?: string;
}

/**
 * One-shot smoke of a single URL: load it, wait a couple frames for
 * rAF/canvas paint, then report console errors + whether it mounted. Works
 * for both `file://` built artifacts and a running dev-server `http://` URL.
 */
export async function smokeUrl(url: string, loadTimeoutMs = 30_000, signal?: AbortSignal, opts?: SmokeOptions): Promise<SmokeResult> {
  if (signal?.aborted) return { consoleErrors: [], pageErrors: [], rootMounted: false, loadError: "aborted" };
  const opened = await openPageWithConsoleCapture(opts?.sessionId);
  const capture = async (): Promise<string | undefined> => {
    if (!opts?.screenshotPath) return undefined;
    try {
      await opened.page.screenshot({ path: opts.screenshotPath, type: "png", fullPage: false });
      return opts.screenshotPath;
    } catch { return undefined; }
  };
  try {
    await opened.page.goto(url, { waitUntil: "load", timeout: loadTimeoutMs });
    await opened.page.waitForTimeout(500);
    if (signal?.aborted) return { consoleErrors: opened.errors, pageErrors: opened.pageErrors, rootMounted: false, loadError: "aborted" };
    const rootMounted = await pageMounted(opened.page);
    // Snapshot phase-1 errors BEFORE any interaction — opened.errors is live,
    // and post-click errors must land in interaction.consoleErrors, not here.
    const result: SmokeResult = {
      consoleErrors: opened.errors.slice(),
      pageErrors: opened.pageErrors.slice(),
      rootMounted,
      screenshotPath: await capture(),
    };
    // Interact whenever the HARD signals are clean (mounted, no uncaught
    // errors). Console chatter doesn't block the click: strict-mode callers
    // fail on it before ever reading the interaction, and hard-signals
    // callers tolerate it by design.
    if (opts?.interact && rootMounted && result.pageErrors.length === 0 && !signal?.aborted) {
      result.interaction = await clickPrimaryAndResmoke(opened, opts.interact);
    }
    return result;
  } catch (e) {
    return { consoleErrors: opened.errors, pageErrors: opened.pageErrors, rootMounted: false, loadError: (e as Error).message.slice(0, 200), screenshotPath: await capture() };
  } finally {
    await opened.close();
  }
}

/** Post-click settle window — same rAF/canvas-paint reasoning as the 500ms
 *  load settle, a touch longer because a Start click typically boots a render
 *  loop rather than just painting static DOM. */
const INTERACT_SETTLE_MS = 800;
const CLICK_TIMEOUT_MS = 5_000;

const FIELD_TIMEOUT_MS = 1_000;
const MAX_FIELDS_TYPED = 5;
const MAX_FIELDS_SEEN = 20;

/** Type a sample value into as few of the page's empty text and number fields
 *  as it takes to have something to press, as a person would before pressing
 *  the button. An "Add" that is disabled, or does nothing, until something is
 *  typed otherwise leaves the click phase with nothing to press, and the app's
 *  save path (its backend included) unrun. The widest field goes first: it is
 *  the one the form is about, and a narrow one beside it (an emoji, a
 *  quantity) is usually optional. Filling every field put "Test" in an emoji
 *  box, and the click then ran the app's validation message instead of its
 *  save (habit-streaks, 2026-11-28). The rest are typed into only while no
 *  button can be pressed. Best-effort: a field that cannot be typed into is
 *  left alone. */
async function typeIntoEmptyFields(page: OpenedPage["page"]): Promise<void> {
  const fields = page.locator('input:not([type]), input[type="text"], input[type="search"], input[type="number"], textarea');
  const count = Math.min(await fields.count().catch(() => 0), MAX_FIELDS_SEEN);
  const empty: Array<{ index: number; width: number }> = [];
  for (let i = 0; i < count; i++) {
    try {
      const field = fields.nth(i);
      if ((await field.inputValue({ timeout: FIELD_TIMEOUT_MS })) !== "") continue;
      const box = await field.boundingBox({ timeout: FIELD_TIMEOUT_MS });
      if (box) empty.push({ index: i, width: box.width });
    } catch { /* hidden or detached: not this page's way in */ }
  }
  empty.sort((a, b) => b.width - a.width || a.index - b.index);
  let typed = 0;
  for (const { index } of empty) {
    if (typed >= MAX_FIELDS_TYPED) break;
    if (typed > 0 && (await page.getByRole("button", { disabled: false }).count().catch(() => 0)) > 0) break;
    const field = fields.nth(index);
    try {
      const numeric = (await field.getAttribute("type", { timeout: FIELD_TIMEOUT_MS })) === "number";
      await field.fill(numeric ? "12" : "Test", { timeout: FIELD_TIMEOUT_MS });
      typed++;
    } catch { /* read-only or detached: left alone */ }
  }
}

async function clickPrimaryAndResmoke(
  opened: OpenedPage,
  opts: { screenshotPath?: string },
): Promise<SmokeInteraction> {
  const { page, errors, pageErrors } = opened;
  const preClickErrorCount = errors.length;
  const preClickPageErrorCount = pageErrors.length;
  await typeIntoEmptyFields(page);
  try {
    // getByRole("button") is the same semantic-locator family the scenario
    // driver resolves steps with: <button>, [role=button], input submit/button.
    // The first one that can be pressed: a button still disabled after the
    // fields were typed into is not the page's way in.
    await page.getByRole("button", { disabled: false }).first().click({ timeout: CLICK_TIMEOUT_MS });
  } catch {
    // No button, or it isn't clickable (hidden, detached). Not a failure —
    // plenty of legitimate apps have no primary action on their first screen.
    return { clicked: false, consoleErrors: [], pageErrors: [], rootMounted: true };
  }
  await page.waitForTimeout(INTERACT_SETTLE_MS);
  const interaction: SmokeInteraction = {
    clicked: true,
    consoleErrors: errors.slice(preClickErrorCount),
    pageErrors: pageErrors.slice(preClickPageErrorCount),
    rootMounted: await pageMounted(page),
  };
  if (opts.screenshotPath) {
    try {
      await page.screenshot({ path: opts.screenshotPath, type: "png", fullPage: false });
      interaction.screenshotPath = opts.screenshotPath;
    } catch { /* best-effort — a capture failure never fails the smoke */ }
  }
  return interaction;
}

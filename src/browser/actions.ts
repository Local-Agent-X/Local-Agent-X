/**
 * Browser actions with progressive fallback.
 *
 * Resolution order when clicking/filling a DurableRef:
 *   1. exact stable identifier — unique id / test hook / HTML name /
 *      placeholder (stable-ids.ts). The only strategy that isn't a guess.
 *   2. role + name (Playwright getByRole) — accessible-name match, fuzzy, and
 *      blind to the HTML `name` attribute
 *   3. visible text (getByText)
 *   4. XPath stored in the ref
 *   5. bounding-box click (last resort — will miss if layout changed)
 *
 * If the ref is offscreen we scroll it into view first. If text-based search
 * finds nothing, we scroll down a viewport at a time and retry — saves the
 * agent from giving up on virtualized/long lists.
 */
import type { Frame, Locator, Page } from "playwright";
import type { DurableRef, ObservationRegistry } from "./observation.js";
import { waitForStability } from "./stability.js";
import { LINE_BREAK, pressKeyCdp } from "./key-press.js";
import { stableSelectors } from "./stable-ids.js";
import { rowContextInPage, rowMatches, rowOfName } from "./ref-row.js";
import { PASSWORD_FIELD_REFUSAL, PasswordFieldRefused, isPasswordFieldType } from "./password-field-rule.js";
import { PressStopped, clickGuarded, guardPagePress } from "./press-guard.js";
import { pressAtPointScript } from "./payment-page-script.js";

/** What the resolution chain does once it has narrowed to one element.
 *  `upload` hands files to the element: into a file input directly, or
 *  through the chooser a click on it opens. */
type RefOp = "click" | "fill" | "select" | "upload";

/** A refusal, not a miss: the next way to reach the same element must not be tried. */
const endsTheChain = (e: unknown): boolean => e instanceof PasswordFieldRefused || e instanceof PressStopped;

export interface ActionResult {
  ok: boolean;
  via: "exact" | "role" | "text" | "xpath" | "coords" | "none";
  message: string;
}

const CLICK_TIMEOUT = 8_000;
const SCROLL_TIMEOUT = 2_000;
// A control that opens a file chooser does so on the click; the wait covers a
// page that fetches something first. Under the per-action budget.
const CHOOSER_TIMEOUT = 4_000;

// Overall wall-clock budget for the whole multi-selector / multi-scroll text
// search. Each probe that MATCHES an element but can't click it (a covered or
// animating overlay button) burns up to CLICK_TIMEOUT before moving on; with 3
// scroll attempts × 6 selector probes that stacks past the browser tool's wedge
// deadline (toolMs−1s ≈ 29s), and the session gets FORCE-KILLED mid-search
// instead of the click just failing. Cap the search well under that so an
// un-dismissable overlay returns a clean "couldn't click" and the model routes
// around (web_fetch / a different source). See tools/browser-tools/wedge-deadline.ts.
const CLICK_TEXT_BUDGET = 12_000;

/**
 * Pick the right Playwright Frame for a ref. Main-frame refs (no
 * frameUrl) resolve against `page`. Same-origin iframe refs (`frameUrl`
 * is set) resolve against the matching child Frame.
 *
 * Matching strategy: prefer URL equality, fall back to the first non-
 * main frame if URL didn't match (covers about:blank / srcdoc iframes
 * whose URL we couldn't capture). If still no match, fall back to the
 * main page — the coords-based click can still hit the right pixel
 * because extract.ts now records iframe-offset rects.
 */
function resolveFrame(page: Page, ref: DurableRef): Frame | Page {
  if (!ref.frameUrl && ref.frameUrl !== "") return page;
  const frames = page.frames();
  if (ref.frameUrl) {
    const byUrl = frames.find(f => f.url() === ref.frameUrl);
    if (byUrl) return byUrl;
  }
  // Empty-string frameUrl (srcdoc/about:blank iframes) or src that
  // didn't survive — pick the first non-main frame as a last resort.
  const nonMain = frames.find(f => f !== page.mainFrame());
  return nonMain ?? page;
}

// A ref id the model is holding can go stale when the page re-renders: the
// element re-enters the registry under a NEW id. recoverStaleRef remaps by
// signature (or unique role+name); the outer clickRefOn/fillRefOn wrappers
// re-observe between attempts, so a first-pass miss becomes a second-pass
// recovery instead of a dead "take a fresh observation" round-trip.
function staleNote(refId: number, ref: DurableRef): string {
  return ref.id === refId ? "" : ` (stale ref [${refId}] auto-recovered as [${ref.id}])`;
}

export async function clickRef(
  page: Page,
  registry: ObservationRegistry,
  refId: number
): Promise<ActionResult> {
  const ref = registry.recoverStaleRef(refId);
  if (!ref) {
    return { ok: false, via: "none", message: `Ref [${refId}] not found — take a fresh observation` };
  }
  return resolveTwice(page, ref, refId, "click");
}

/** Hand local files to the ref: a file input gets them directly (hidden or
 *  not — identity, not pixels, is what an upload needs), any other control is
 *  clicked and the chooser it opens is answered. `files` were confined and
 *  scanned by the tool layer. */
export async function uploadRef(
  page: Page,
  registry: ObservationRegistry,
  refId: number,
  files: string[],
): Promise<ActionResult> {
  const ref = registry.recoverStaleRef(refId);
  if (!ref) {
    return { ok: false, via: "none", message: `Ref [${refId}] not found — take a fresh observation` };
  }
  return resolveTwice(page, ref, refId, "upload", "", files);
}

/** One chain pass, then (CDP parity with the in-app driver) a second after
 *  1.5 s for a page still settling. */
async function resolveTwice(page: Page, ref: DurableRef, refId: number, op: RefOp, value = "", files: string[] = []): Promise<ActionResult> {
  await scrollRefIntoView(page, ref);
  const trace = await tryResolutionChain(page, ref, op, value, files);
  if (trace.ok) return { ...trace, message: trace.message + staleNote(refId, ref) };

  await page.waitForTimeout(1500);
  const retry = await tryResolutionChain(page, ref, op, value, files);
  return retry.ok ? { ...retry, message: retry.message + staleNote(refId, ref) } : retry;
}

export async function fillRef(
  page: Page,
  registry: ObservationRegistry,
  refId: number,
  value: string
): Promise<ActionResult> {
  const ref = registry.recoverStaleRef(refId);
  if (!ref) {
    return { ok: false, via: "none", message: `Ref [${refId}] not found — take a fresh observation` };
  }
  if (isPasswordFieldType(ref.type)) return { ok: false, via: "none", message: `[${refId}] ${PASSWORD_FIELD_REFUSAL}` };

  // A <select> cannot be typed into, but "put this value in this ref" is a
  // well-defined intent on one — the in-app backend has always honoured it
  // (in-app-actions.ts selectFillScript). The element decides the DOM
  // operation, so `fill` and `select` on the same ref do the same thing and
  // the two backends can't disagree about what a ref-addressed write means.
  const op: RefOp = ref.tag.toUpperCase() === "SELECT" ? "select" : "fill";
  await scrollRefIntoView(page, ref);
  try {
    const trace = await tryResolutionChain(page, ref, op, value);
    if (trace.ok) return { ...trace, message: trace.message + staleNote(refId, ref) };
    await page.waitForTimeout(1500);
    const retry = await tryResolutionChain(page, ref, op, value);
    return retry.ok ? { ...retry, message: retry.message + staleNote(refId, ref) } : retry;
  } catch (e) {
    if (e instanceof PasswordFieldRefused) return { ok: false, via: "none", message: `[${refId}] ${PASSWORD_FIELD_REFUSAL}` };
    throw e;
  }
}

async function scrollRefIntoView(page: Page, ref: DurableRef): Promise<void> {
  if (ref.inViewport || !ref.xpath) return;
  try {
    const root = resolveFrame(page, ref);
    await root.locator(`xpath=${ref.xpath}`).first().scrollIntoViewIfNeeded({ timeout: SCROLL_TIMEOUT });
  } catch {
    // Element may have moved — resolution chain handles the rest.
  }
}

/**
 * Narrow a stable-key locator to ONE element, or null when it matches nothing.
 *
 * A key can legitimately be shared — a radio group's `name`, a placeholder
 * repeated down a table — so ambiguity is resolved the same way the in-app
 * chain resolves it (in-app-script-helpers.ts EXACT_MATCH_SRC): pick the
 * candidate nearest the ref's observed centre. The coordinates come from the
 * same snapshot as the ref, so proximity reflects the element the model saw;
 * DOM order carries no such signal. Capped so a pathological page can't turn
 * one strategy into hundreds of round-trips.
 */
const AMBIGUOUS_CANDIDATE_CAP = 12;

async function pickStable(loc: Locator, ref: DurableRef): Promise<Locator | null> {
  const count = await loc.count();
  if (count === 0) return null;
  if (count === 1) return (await inRefRow(loc.first(), ref)) ? loc.first() : null;
  let best: Locator | null = null;
  let bestDist = Number.MAX_VALUE;
  for (let i = 0; i < Math.min(count, AMBIGUOUS_CANDIDATE_CAP); i++) {
    const candidate = loc.nth(i);
    if (!(await inRefRow(candidate, ref))) continue;
    const box = await candidate.boundingBox().catch(() => null);
    if (!box) continue;
    const dx = box.x + box.width / 2 - ref.rect.x;
    const dy = box.y + box.height / 2 - ref.rect.y;
    const d = dx * dx + dy * dy;
    if (d < bestDist) { bestDist = d; best = candidate; }
  }
  return best;
}

/** Whether the element is in the row the ref's name says (ref-row.ts). A ref
 *  with no row, or an element with text of its own, has nothing to check. */
async function inRefRow(loc: Locator, ref: DurableRef): Promise<boolean> {
  const want = rowOfName(ref.name);
  if (!want) return true;
  const own = await loc.textContent({ timeout: CLICK_TIMEOUT }).catch(() => null);
  if (own && own.trim()) return true;
  const seen = await loc.evaluate(rowContextInPage).catch(() => null);
  return seen !== null && rowMatches(seen, want);
}

/** Apply the op to a resolved locator. `select` is a distinct DOM operation —
 *  a <select> cannot be typed into — but from the model's side it is the same
 *  "put this value in this ref" intent as fill, so it shares the whole chain. */
async function applyOp(page: Page, loc: Locator, op: RefOp, value: string, files: string[]): Promise<void> {
  if (op === "click") await clickGuarded(loc, CLICK_TIMEOUT);
  else if (op === "select") await loc.selectOption(value, { timeout: CLICK_TIMEOUT });
  else if (op === "upload") await uploadInto(page, loc, files);
  else {
    // The element itself decides, whatever the snapshot recorded.
    if (isPasswordFieldType(await loc.getAttribute("type", { timeout: CLICK_TIMEOUT }))) throw new PasswordFieldRefused();
    const lines = value.split(/\r\n?|\n/);
    const richText = lines.length > 1 && (await loc.evaluate((el) => (el as unknown as { isContentEditable?: boolean }).isContentEditable === true));
    if (!richText) return loc.fill(value, { timeout: CLICK_TIMEOUT });
    // A rich-text box gets its lines the way a person types them: handed one
    // text with newlines in it, an editor that keeps its own document drops them.
    await loc.fill("", { timeout: CLICK_TIMEOUT });
    for (const [i, line] of lines.entries()) {
      if (i > 0) await pressKeyCdp(page, LINE_BREAK, { guard: false });
      if (line) await page.keyboard.insertText(line);
    }
  }
}

/** Files into the element: straight into a file input (Playwright resolves a
 *  label to its control), otherwise through the chooser a click on it opens. */
async function uploadInto(page: Page, loc: Locator, files: string[]): Promise<void> {
  const isFileInput = await loc
    .evaluate((el) => el.tagName === "INPUT" && String((el as unknown as { type?: string }).type).toLowerCase() === "file")
    .catch(() => false);
  if (isFileInput) {
    await loc.setInputFiles(files, { timeout: CLICK_TIMEOUT });
    return;
  }
  await viaFileChooser(page, files, () => clickGuarded(loc, CLICK_TIMEOUT));
}

/** Answer the file chooser `trigger` opens with `files`; no OS picker shows. */
async function viaFileChooser(page: Page, files: string[], trigger: () => Promise<void>): Promise<void> {
  const opened = page.waitForEvent("filechooser", { timeout: CHOOSER_TIMEOUT });
  opened.catch(() => { /* awaited below; a failed trigger must not leave it unhandled */ });
  await trigger();
  const chooser = await opened;
  if (!chooser.isMultiple() && files.length > 1) throw new Error("the page's file chooser takes ONE file — pass a single path");
  await chooser.setFiles(files);
}

async function tryResolutionChain(
  page: Page,
  ref: DurableRef,
  op: RefOp,
  value = "",
  files: string[] = [],
): Promise<ActionResult> {
  // click and upload both land on a visible control, so both may fall back to
  // its rendered text and to its observed point.
  const pointable = op === "click" || op === "upload";
  const act = (loc: Locator) => applyOp(page, loc, op, value, files);
  // Pick the right frame up front — main page or same-origin iframe.
  // The role/text/xpath locators all need to be scoped to the frame that
  // actually contains the element; otherwise Playwright queries the main
  // frame's accessibility tree and finds nothing (the regression that
  // broke the customer PO-entry workflow).
  const root = resolveFrame(page, ref);
  const inIframe = root !== page;
  const viaSuffix = inIframe ? " (iframe)" : "";

  // EXACT identity first. Everything below guesses: getByRole matches the
  // ACCESSIBLE name (which excludes the HTML `name` attribute entirely, so
  // `<input id="po-number" name="PO NUMBER">` is unmatchable there), getByText
  // matches rendered content, the XPath is an index path that rots on the first
  // re-render, and coords rot on the first re-layout. A durable identifier
  // needs none of that.
  for (const s of stableSelectors(ref.ids, ref.tag)) {
    try {
      const loc = await pickStable(root.locator(s.sel), ref);
      if (!loc) continue;
      await act(loc);
      return { ok: true, via: "exact", message: `[${ref.id}] ${op} via ${s.key}${viaSuffix}` };
    } catch (e) { if (endsTheChain(e)) throw e; /* else fall through */ }
  }

  // An element whose name IS the ref's name before one that merely contains
  // it: a "Choose saved key" tab must not take a click meant for "Save"
  // (in-app-resolve-scripts.ts ACC_EXACT_SRC, 2026-11-08).
  if (ref.role && ref.name) {
    for (const exact of [true, false]) {
      try {
        const loc = root.getByRole(ref.role as Parameters<Page["getByRole"]>[0], { name: ref.name, exact });
        if ((await loc.count()) > 0) {
          await act(loc.first());
          return { ok: true, via: "role", message: `[${ref.id}] ${op} via role/name (${ref.role} "${ref.name}")${viaSuffix}` };
        }
      } catch (e) { if (endsTheChain(e)) throw e; /* else fall through */ }
    }
  }

  if (pointable && ref.name) {
    for (const exact of [true, false]) {
      try {
        const loc = root.getByText(ref.name, { exact });
        if ((await loc.count()) > 0) {
          await act(loc.first());
          return { ok: true, via: "text", message: `[${ref.id}] ${op} via visible text "${ref.name}"${viaSuffix}` };
        }
      } catch (e) { if (endsTheChain(e)) throw e; /* else fall through */ }
    }
  }

  if (ref.xpath) {
    try {
      const loc = root.locator(`xpath=${ref.xpath}`);
      if ((await loc.count()) > 0 && (await inRefRow(loc.first(), ref))) {
        await act(loc.first());
        return { ok: true, via: "xpath", message: `[${ref.id}] ${op} via XPath${viaSuffix}` };
      }
    } catch (e) { if (endsTheChain(e)) throw e; /* else fall through */ }
  }

  // Coords fallback uses the page-level mouse — extract.ts now records
  // iframe-offset coordinates in ref.rect, so clicking at those coords
  // hits the iframe pixel correctly regardless of which frame owns the
  // element. `fill` has no coords path because there's no "type at this
  // pixel" — keep the limitation; agents that need iframe-fill use the
  // role/xpath paths above which now route via root. An upload clicks the
  // point the same way and answers the chooser that click opens.
  if (pointable && ref.rect.width > 0 && ref.rect.height > 0) {
    try {
      const clickPoint = async () => {
        await guardPagePress(page, pressAtPointScript(ref.rect.x, ref.rect.y));
        await page.mouse.click(ref.rect.x, ref.rect.y);
      };
      if (op === "upload") await viaFileChooser(page, files, clickPoint);
      else await clickPoint();
      return { ok: true, via: "coords", message: `[${ref.id}] ${op} via coords (${ref.rect.x},${ref.rect.y})${viaSuffix} — layout-dependent, verify result` };
    } catch (e) { if (endsTheChain(e)) throw e; /* else fall through */ }
  }

  return {
    ok: false,
    via: "none",
    message: `[${ref.id}] ${ref.role} "${ref.name}"${viaSuffix} — all resolution strategies failed. Re-observe the page.`,
  };
}

/**
 * Click-by-visible-text without a snapshot. Tries text match, then role-scoped
 * text match. If nothing is found in the current viewport, scrolls down up to
 * twice and retries — handles virtualized lists and long-scroll pages where
 * the target is below the fold.
 */
export async function clickByText(page: Page, text: string, budgetMs = CLICK_TEXT_BUDGET): Promise<ActionResult> {
  await waitForStability(page);
  const vh = page.viewportSize()?.height ?? 800;
  const deadline = Date.now() + budgetMs;

  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await tryClickByText(page, text, deadline);
    if (result.ok) return result;
    if (Date.now() >= deadline) break;
    if (attempt < 2) {
      await page.evaluate(`window.scrollBy(0, ${vh})`).catch(() => {});
      await page.waitForTimeout(400);
    }
  }
  return { ok: false, via: "none", message: `no clickable element matching text "${text}" found (it may be covered by an overlay — try web_fetch or a different source)` };
}

// Each click gets the smaller of CLICK_TIMEOUT and the time left in the budget,
// so a series of matching-but-unclickable probes can't outlast the wedge
// deadline. Floors at 500ms so a click at the very end of the budget still gets
// a real (if brief) attempt rather than 0.
function remainingClickTimeout(deadline: number): number {
  return Math.max(500, Math.min(CLICK_TIMEOUT, deadline - Date.now()));
}

async function tryClickByText(page: Page, text: string, deadline: number): Promise<ActionResult> {
  try {
    const loc = page.getByText(text, { exact: false });
    if ((await loc.count()) > 0) {
      await loc.first().scrollIntoViewIfNeeded({ timeout: SCROLL_TIMEOUT }).catch(() => {});
      await clickGuarded(loc.first(), remainingClickTimeout(deadline));
      return { ok: true, via: "text", message: `clicked visible text "${text}"` };
    }
  } catch (e) { if (endsTheChain(e)) throw e; /* else continue */ }

  for (const role of ["button", "link", "menuitem", "tab", "checkbox"] as const) {
    if (Date.now() >= deadline) break;
    try {
      const loc = page.getByRole(role, { name: text, exact: false });
      if ((await loc.count()) > 0) {
        await loc.first().scrollIntoViewIfNeeded({ timeout: SCROLL_TIMEOUT }).catch(() => {});
        await clickGuarded(loc.first(), remainingClickTimeout(deadline));
        return { ok: true, via: "role", message: `clicked ${role} "${text}"` };
      }
    } catch (e) { if (endsTheChain(e)) throw e; /* else continue */ }
  }
  return { ok: false, via: "none", message: `no match for "${text}" in current viewport` };
}

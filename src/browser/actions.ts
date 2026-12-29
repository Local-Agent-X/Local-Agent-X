/**
 * Browser actions with progressive fallback.
 *
 * Which control a ref is for is found once, in its own frame (ref-control.ts), and
 * only that control is acted on: first with a click that waits for it to be
 * visible, still and uncovered (guarded-click.ts), then at the middle of it, when what
 * lies there is that control (press-point.ts).
 *
 * If text-based search finds nothing, we scroll down a viewport at a time and
 * retry — saves the agent from giving up on virtualized/long lists.
 */
import type { Locator, Page } from "playwright";
import type { DurableRef, ObservationRegistry } from "./observation.js";
import { waitForStability } from "./stability.js";
import { LINE_BREAK, pressKeyCdp } from "./key-press.js";
import type { ControlFacts } from "./control-facts.js";
import { controlOfRef, type Control } from "./ref-control.js";
import { commitsByName } from "./name-marks.js";
import { nowCalled } from "./ref-fit.js";
import { exactUnusable, listedOnceAs, longerNamesScript, mustBeSure, pickByText, takenFor, wordForms, type TextPick } from "./text-match.js";
import { pressPointOf } from "./press-point.js";
import { afterPress, checkTaken, elementGone, NotPressed, PressedInVain, timeForAnotherTry, timeToWait, type PressReach } from "./single-press.js";
import { PASSWORD_FIELD_REFUSAL, PasswordFieldRefused, isPasswordFieldType } from "./password-field-rule.js";
import { noteFill, PressStopped } from "./press-guard.js";
import { pressControl, pressControlAt } from "./guarded-click.js";

/** What the resolution chain does once it has narrowed to one element.
 *  `upload` hands files to the element: into a file input directly, or
 *  through the chooser a click on it opens. */
type RefOp = "click" | "fill" | "select" | "upload";

export interface ActionResult {
  ok: boolean;
  via: "exact" | "role" | "text" | "xpath" | "coords" | "none";
  message: string;
  /** Set when a press was sent, whatever came of it: nothing may press again
   *  for this call (single-press.ts). */
  reach?: PressReach;
  /** The element was taken out of the page before it could be pressed. */
  replaced?: boolean;
  /** Several fit and nothing tells them apart: a new look would not either. */
  unclear?: boolean;
  /** No control has the words. */
  missing?: boolean;
}

const CLICK_TIMEOUT = 8_000;
// How long a click waits for its control to be free: for the rest of the call,
// less what is kept back (single-press.ts). One with no name and no identifier
// is most often the real box under a drawn one, which is covered for good.
const CLICK_WAIT = 24_000;
const clickWait = (ref: DurableRef): number => (ref.name || ref.ids ? CLICK_WAIT : CLICK_TIMEOUT);
const SCROLL_TIMEOUT = 2_000;
// A control that opens a file chooser may fetch something first. It is pressed
// once, so the wait for the chooser is what the call has left, up to this.
const CHOOSER_TIMEOUT = 20_000;

// Overall wall-clock budget for the whole multi-selector / multi-scroll text
// search. Each probe that MATCHES an element but can't click it (a covered or
// animating overlay button) burns up to CLICK_TIMEOUT before moving on; with 3
// scroll attempts × 6 selector probes that stacks past the browser tool's wedge
// deadline (toolMs−1s ≈ 29s), and the session gets FORCE-KILLED mid-search
// instead of the click just failing. Cap the search well under that so an
// un-dismissable overlay returns a clean "couldn't click" and the model routes
// around (web_fetch / a different source). See tools/browser-tools/wedge-deadline.ts.
const CLICK_TEXT_BUDGET = 12_000;
// Reading which control it would be waits for nothing but the page.
const READ_TEXT_BUDGET = 4_000;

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
  checkTaken(ref);
  const trace = await tryResolutionChain(page, ref, op, value, files);
  if (trace.ok || trace.reach) return { ...trace, message: trace.message + staleNote(refId, ref) };
  if (!timeForAnotherTry()) return trace;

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

/** The one press a chain may send. */
interface SentPress { reach?: PressReach }

/** Apply the op to a resolved control. `select` is a distinct DOM operation —
 *  a <select> cannot be typed into — but from the model's side it is the same
 *  "put this value in this ref" intent as fill, so it shares the whole chain. */
async function applyOp(page: Page, control: Control, ref: DurableRef, op: RefOp, value: string, files: string[], press: SentPress): Promise<void> {
  if (op === "fill" || op === "select") await noteFill(page);
  if (op === "click") press.reach = await pressControl(page, control, clickWait(ref));
  else if (op === "select") await control.selectOption(value, { timeout: CLICK_TIMEOUT });
  else if (op === "upload") await uploadInto(page, control, ref, files, press);
  else {
    // The element itself decides, whatever the snapshot recorded.
    if (isPasswordFieldType(await control.getAttribute("type"))) throw new PasswordFieldRefused();
    const lines = value.split(/\r\n?|\n/);
    const richText = lines.length > 1 && (await control.evaluate((el) => el.isContentEditable === true));
    if (!richText) return control.fill(value, { timeout: CLICK_TIMEOUT });
    // A rich-text box gets its lines the way a person types them: handed one
    // text with newlines in it, an editor that keeps its own document drops them.
    await control.fill("", { timeout: CLICK_TIMEOUT });
    for (const [i, line] of lines.entries()) {
      if (i > 0) await pressKeyCdp(page, LINE_BREAK, { guard: false });
      if (line) await page.keyboard.insertText(line);
    }
  }
}

/** Files into the element: straight into a file input (Playwright resolves a
 *  label to its control), otherwise through the chooser a click on it opens. */
async function uploadInto(page: Page, control: Control, ref: DurableRef, files: string[], press: SentPress): Promise<void> {
  const isFileInput = await control
    .evaluate((el) => el.tagName === "INPUT" && String(el.type).toLowerCase() === "file")
    .catch(() => false);
  if (isFileInput) {
    await control.setInputFiles(files, { timeout: CLICK_TIMEOUT });
    return;
  }
  await viaFileChooser(page, files, press, () => pressControl(page, control, clickWait(ref)));
}

/** Answer the file chooser `trigger` opens with `files`; no OS picker shows.
 *  When the control was pressed and no chooser took the files, that is the end:
 *  trying the next way would press it again. */
async function viaFileChooser(page: Page, files: string[], press: SentPress, trigger: () => Promise<PressReach>): Promise<void> {
  const opened = page.waitForEvent("filechooser", { timeout: CLICK_WAIT + CHOOSER_TIMEOUT });
  opened.catch(() => { /* awaited below; a failed trigger must not leave it unhandled */ });
  press.reach = await trigger();
  const waitMs = timeToWait(CHOOSER_TIMEOUT);
  const chooser = await afterPress(page, opened, waitMs);
  if (chooser === "dialog") {
    if (press.reach === "landed") press.reach = "dialog";
    throw new PressedInVain("the control was pressed once and a dialog opened, so no file went in");
  }
  if (!chooser) throw new PressedInVain(`the control was pressed once and no file chooser had opened ${Math.round(waitMs / 1_000)} s later, so no file went in. It was not pressed again: look at the page, and target the file input itself if there is one`);
  press.reach = "landed";
  if (!chooser.isMultiple() && files.length > 1) throw new PressedInVain("the page's file chooser takes ONE file — pass a single path");
  await chooser.setFiles(files).catch((e: Error) => { throw new PressedInVain(`the file chooser opened, but the files did not go in: ${e.message.split("\n")[0]}`); });
}

async function tryResolutionChain(page: Page, ref: DurableRef, op: RefOp, value = "", files: string[] = []): Promise<ActionResult> {
  const press: SentPress = {};
  try {
    return { ...(await runResolutionChain(page, ref, op, value, files, press)), ...press };
  } catch (e) {
    if (!(e instanceof PressedInVain)) throw e;
    return { ok: false, via: "none", message: `[${ref.id}] ${op}: ${e.message}`, ...press };
  }
}

/** An error no other way of reaching the element may follow: a refusal, a press
 *  that waits for the owner, one that was made. */
const isFinal = (e: unknown): boolean => e instanceof PasswordFieldRefused || e instanceof PressStopped || e instanceof PressedInVain || (e instanceof NotPressed && e.why !== "time");

/** A page that draws itself again puts a new element in the control's place, and
 *  the one that was found is gone. It is looked for again, by the same rule, for
 *  as long as the call has time. After this many tries its point is clicked as
 *  soon as it is found: some pages leave no element standing for longer. */
const REPLACED_TRIES = 3;
const REPLACED = " It was replaced each time before it could be pressed, so nothing was pressed.";

async function runResolutionChain(page: Page, ref: DurableRef, op: RefOp, value: string, files: string[], press: SentPress): Promise<ActionResult> {
  for (let replaced = 0; ; replaced++) {
    const result = await actOnRef(page, ref, op, value, files, press, replaced < REPLACED_TRIES);
    if (result !== "replaced") return result;
    if (!timeForAnotherTry()) return failedRef(ref, REPLACED);
  }
}

const failedRef = (ref: DurableRef, why: string): ActionResult =>
  ({ ok: false, via: "none", message: `[${ref.id}] ${ref.role} "${ref.name}" — all resolution strategies failed.${why} Re-observe the page.` });

/** Finds the control and acts on it; "replaced" when it was taken out of the page before it could be. */
async function actOnRef(page: Page, ref: DurableRef, op: RefOp, value: string, files: string[], press: SentPress, byElement: boolean): Promise<ActionResult | "replaced"> {
  const found = await controlOfRef(page, ref, op === "upload");
  if ("why" in found) return { ...failedRef(ref, found.why), unclear: found.unclear };
  const { control, via, key, now, is, inFrame } = found;
  if (is && op !== "fill" && op !== "select") checkTaken(is);
  const suffix = (inFrame ? " (iframe)" : "") + nowCalled(now);
  const how = { exact: key, role: `role/name (${ref.role} "${ref.name}")`, text: `visible text "${ref.name}"`, xpath: "XPath" }[via];
  // The page-level mouse has no "fill at this pixel".
  const pointable = op === "click" || op === "upload";
  if (byElement || !pointable) {
    try {
      await applyOp(page, control, ref, op, value, files, press);
      return { ok: true, via, message: `[${ref.id}] ${op} via ${how}${suffix}` };
    } catch (e) {
      if (isFinal(e)) throw e;
      if (elementGone(e)) return "replaced";
      /* never pressed: its own point is left */
    }
  }

  // The page-level mouse, at the control's own middle, in whichever frame it is.
  // An upload clicks the point the same way and answers the chooser that click opens.
  if (!pointable) return failedRef(ref, "");
  const at = await pressPointOf(control);
  if (!at) return failedRef(ref, "");
  if ("by" in at) return at.gone ? "replaced" : failedRef(ref, ` Nothing was pressed: ${at.by} lies over the control.`);
  let covered: { by: string; gone?: boolean } | undefined;
  try {
    const clickPoint = async (): Promise<PressReach> => {
      const reach = await pressControlAt(page, control, at);
      if (typeof reach === "string") return reach;
      covered = reach;
      throw new Error(`${reach.by} lies over the control`);
    };
    if (op === "upload") await viaFileChooser(page, files, press, clickPoint);
    else press.reach = await clickPoint();
    return { ok: true, via: "coords", message: `[${ref.id}] ${op} via coords (${Math.round(at.x)},${Math.round(at.y)})${suffix} — layout-dependent, verify result` };
  } catch (e) {
    if (isFinal(e)) throw e;
    if (covered) return covered.gone ? "replaced" : failedRef(ref, ` Nothing was pressed: ${covered.by} lies over the control.`);
    /* no time was left for it */
  }
  return failedRef(ref, "");
}

/**
 * Click-by-visible-text without a snapshot; which match is taken is
 * text-match.ts's to say. If nothing is found in the current viewport, scrolls
 * down up to twice and retries — handles virtualized lists and long-scroll pages
 * where the target is below the fold.
 */
export async function clickByText(page: Page, text: string, budgetMs = CLICK_TEXT_BUDGET, refs: readonly DurableRef[] = []): Promise<ActionResult> {
  await waitForStability(page);
  const vh = page.viewportSize()?.height ?? 800;
  const deadline = Date.now() + budgetMs;

  let replaced = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await firstMatch(page, text, deadline, refs, (match) => pressMatch(page, text, match, deadline, replaced >= REPLACED_TRIES));
    if (result?.ok) return result;
    if (Date.now() >= deadline) break;
    // Replaced while it was being clicked: it is still here, look for it again.
    if (result?.replaced) { replaced++; attempt--; continue; }
    if (attempt < 2) {
      await page.evaluate(`window.scrollBy(0, ${vh})`).catch(() => {});
      await page.waitForTimeout(400);
    }
  }
  return { ok: false, via: "none", missing: true, message: `no clickable element matching text "${text}" found (it may be covered by an overlay — try web_fetch or a different source)` };
}

/** The control `clickByText` would press for these words as the page is, read and
 *  not pressed, nor scrolled to; null when there is none, or only text that is in
 *  no control. One that comes later is judged when it is pressed. */
export function controlByText(page: Page, text: string, refs: readonly DurableRef[] = []): Promise<ControlFacts | null> {
  const deadline = Date.now() + READ_TEXT_BUDGET;
  return byWordsOrNumber(refs, text, () => firstMatch(page, text, deadline, refs, async ({ pick }) => ({ taken: pick.taken ?? null })), (found) => found === null, async (ref) => ({ taken: ref as ControlFacts | null }))
    .then((found) => found?.taken ?? null);
}

/** A control sought by its words, and where nothing has them as they are listed (a name
 *  cut, or with signs the list writes otherwise, or only announced), the one control
 *  that is listed so. */
export async function byWordsOrNumber<T>(refs: readonly DurableRef[], words: string, byWords: () => Promise<T>, isMissing: (found: T) => boolean, byNumber: (ref: DurableRef) => Promise<T>): Promise<T> {
  const listed = listedOnceAs(refs, words);
  if (!listed) return byWords();
  try {
    const found = await byWords();
    return isMissing(found) ? await byNumber(listed) : found;
  } catch (e) {
    if (e instanceof NotPressed && e.why === "guess") return byNumber(listed);
    throw e;
  }
}

interface TextMatch { found: Locator; pick: TextPick; role: string }

/** `use` on the best match there is: a control that can be pressed as it is, a
 *  control at all, then anything drawn. */
async function firstMatch<T>(page: Page, text: string, deadline: number, refs: readonly DurableRef[], use: (match: TextMatch) => Promise<T | null>): Promise<T | null> {
  let why = "";
  const attempt = async (found: Locator, role: string, kind: "usable" | "control" | "any"): Promise<T | null> => {
    if (Date.now() >= deadline || (await found.count()) === 0) return null;
    const pick = await found.evaluateAll(pickByText, { usableOnly: kind === "usable", words: text.replace(/\s+/g, " ").trim().toLowerCase(), whole: commitsByName(text) });
    why ||= pick.unusable ?? "";
    if (pick.at < 0 || (kind !== "any" && !pick.control && !role)) return null;
    if (pick.control) mustBeSure(text, pick.names, refs);
    return use({ found, pick, role });
  };
  const forms = wordForms(text);
  for (const kind of ["usable", "control"] as const) for (const [i, form] of forms.entries()) {
    const inText = await attempt(page.getByText(form), "", kind);
    if (inText !== null) return inText;
    for (const role of ["button", "link", "menuitem", "tab", "checkbox"] as const) {
      const byRole = await attempt(page.getByRole(role, { name: form }), role, kind);
      if (byRole !== null) return byRole;
    }
    // Called exactly that, and not to be pressed: no longer name is taken for it.
    if (why && i === 0) throw new NotPressed("unusable", exactUnusable(text, why, await page.evaluate(longerNamesScript(text)), refs));
  }
  for (const form of forms) {
    const anywhere = await attempt(page.getByText(form), "", "any");
    if (anywhere !== null) return anywhere;
  }
  return null;
}

// Each click gets the smaller of CLICK_TIMEOUT and the time left in the budget,
// so a series of matching-but-unclickable probes can't outlast the wedge
// deadline. Floors at 500ms so a click at the very end of the budget still gets
// a real (if brief) attempt rather than 0.
function remainingClickTimeout(deadline: number): number {
  return Math.max(500, Math.min(CLICK_TIMEOUT, deadline - Date.now()));
}

/** Presses the match. Null when it is gone; a match that is there and cannot be
 *  clicked is not made up for with another. */
async function pressMatch(page: Page, text: string, { found, pick, role }: TextMatch, deadline: number, atPoint: boolean): Promise<ActionResult | null> {
  const what = role ? `${role} "${text}"` : `visible text "${text}"`;
  checkTaken(pick.taken);
  try {
    const control = await found.nth(pick.at).elementHandle({ timeout: SCROLL_TIMEOUT }) as unknown as Control | null;
    if (!control) return null;
    await control.scrollIntoViewIfNeeded({ timeout: SCROLL_TIMEOUT }).catch(() => { /* the click scrolls too */ });
    const at = atPoint ? await pressPointOf(control) : null;
    if (at && "by" in at) return { ok: false, via: "none", message: `${what} could not be clicked`, replaced: at.gone };
    const reach = at ? await pressControlAt(page, control, at) : await pressControl(page, control, remainingClickTimeout(deadline));
    if (typeof reach !== "string") return { ok: false, via: "none", message: `${what} could not be clicked`, replaced: reach.gone };
    return { ok: true, via: role ? "role" : "text", message: `clicked ${what}${takenFor(text, pick.name, pick.count)}`, reach };
  } catch (e) {
    if (isFinal(e)) throw e;
    return { ok: false, via: "none", message: `${what} could not be clicked`, replaced: elementGone(e) };
  }
}

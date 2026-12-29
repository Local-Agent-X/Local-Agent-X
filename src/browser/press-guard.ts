/**
 * The last look before the agent's press reaches a page: every click and
 * activating key of both backends comes through here with the element it is
 * about to land on, so what is judged is what is pressed. Nothing is resolved
 * ahead of time and hoped to be the same later.
 *
 * A press that is a payment step (payment-page.ts) is not made: the call stops
 * there, the tool layer asks the owner (tools/browser-tools/money-press-gate.ts),
 * and the action runs again with that one press cleared. If the page now
 * offers something else in its place, the press is a different one and stops
 * again. A cleared press is made once per call: a retry of it after a failure
 * could be a second payment.
 *
 * In the same read the control under the press is held against the one the
 * gates judged and the owner said yes to (`taken`, browser/single-press.ts): one
 * that is another by now is not pressed for it.
 *
 * A press on a page that can't be read is asked about on any page, the owner's
 * own app on this machine included: not being able to tell is not a no.
 * When it is the desktop app that is too old to look, the press says so: that is
 * nothing about the page.
 *
 * Only the browser tool's own actions run under a guard. A person's tap from
 * the phone or the live view is theirs and is not judged.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Page } from "playwright";
import { beginsPayment, pageKeyOf, paymentPressReason, type PressFacts } from "./payment-page.js";
import { notePage, notePaymentBegun, noteSteps, OPENER_STEP, openerOf, pageUnread, _resetPaymentMemoryForTest } from "./payment-memory.js";
import { pressOnFocus, type PressHow, type PressRead } from "./payment-page-script.js";
import { tabAddress, tabSteps, readPage, readView, type TabStep } from "./isolated-read.js";
import type { KeyPress } from "./key-press.js";
import type { ControlFacts } from "./control-facts.js";
import { whileJudged } from "./press-watch.js";

/** A press that waits for the owner. */
export interface PaymentPress {
  /** What the press is, for the card. */
  label: string;
  /** All the control is called, where it goes by more than one name. */
  names: string[];
  /** Why it is a payment step; "" when all that is known is `unchecked`. */
  why: string;
  /** Nothing could look at what it lands on, for this reason. */
  unchecked?: "app-outdated";
  pageUrl: string;
  /** The element's id and name, beside its label. */
  ident: string;
  /** This press and no other: the page, the element and the reason. */
  key: string;
  /** The same but for what it is called; absent when it could not be read. */
  place?: string;
  /** The control as the snapshot names one; absent when it could not be read. */
  controls?: ControlFacts[];
  /** What the page said of the payment in the read that judged the press. */
  stated?: string;
}

export interface PressGuard {
  sessionId: string;
  /** Where the backend last knew the page to be, for a page that won't say. */
  pageUrl: () => string;
  /** The owner has said yes to this press. */
  cleared: (press: PaymentPress) => boolean;
  /** Whether what the press lands on is still what it was meant for. Throws when
   *  it may not be pressed at all; a reason to ask when it might pay. */
  taken?: (press: Pick<PaymentPress, "label" | "ident" | "names" | "stated"> & { url: string; controls: ControlFacts[] | null }) => string | null;
  /** The card said what the page says of the payment: read it again, in the very
   *  look that judges the press. */
  withStated?: () => string;
  /** What the page says of the payment is not all there, or the control's name may
   *  be a clock: it is looked at again. */
  unsettled?: (facts: Pick<PressFacts, "stated" | "controls">) => boolean;
  /** Whether a dialog's own words are about paying. */
  saysMoney?: (message: string) => boolean;
}

interface GuardState extends PressGuard { stopped?: PaymentPress; made?: PaymentPress }

/** Thrown where a press would be made and may not be. A chain that tries one
 *  way to press after another ends on it. */
export class PressStopped extends Error {
  constructor(message = "This press waits for the user's yes.") {
    super(message);
    this.name = "PressStopped";
  }
}

/** Reading the page must not hold a press up; past this it is unreadable. A
 *  page still loading can keep its scripts busy for a second or two. */
const READ_TIMEOUT_MS = 5_000;
/** Between two tries at a page that was replaced while it was read. */
const READ_AGAIN_MS = 150;

/** How often, and after how long, a payment that is being worked out is looked at again. */
export const UNSETTLED_LOOKS = 6;
export const UNSETTLED_MS = 250;

const active = new AsyncLocalStorage<GuardState>();

export type GuardedRun<T> = { stopped: PaymentPress } | { stopped?: undefined; value: T; made?: PaymentPress };

/** Run one browser action under a guard. A stop wins over whatever the action
 *  returned or threw: a handler that caught it has still not pressed. */
export async function withPressGuard<T>(guard: PressGuard, run: () => Promise<T>): Promise<GuardedRun<T>> {
  const state: GuardState = { ...guard };
  try {
    const value = await active.run(state, () => whileJudged(run));
    return state.stopped ? { stopped: state.stopped } : { value, ...(state.made ? { made: state.made } : {}) };
  } catch (e) {
    if (state.stopped) return { stopped: state.stopped };
    throw e;
  }
}

/** The page, its view or the browser is gone: nothing can be pressed there, and
 *  there is nothing to ask about. */
function isGone(e: unknown): boolean {
  const { name, message } = e as Error;
  return /^Bridge(?:Unavailable|ViewClosed|Deadline)Error$/.test(name) || /has been closed|target closed|target crashed/i.test(message);
}

const isOutdatedApp = (e: unknown): boolean => (e as Error).name === "BridgeOutdatedError";

/** The facts, or null when the page can't be read. */
async function readFacts(read: () => Promise<PressFacts | null>): Promise<PressFacts | "app-outdated" | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS); });
  const once = () => Promise.race([read(), timedOut]);
  try {
    return await once().catch(async (e) => {
      if (isGone(e) || isOutdatedApp(e)) throw e;
      await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_MS));
      return once();
    });
  } catch (e) {
    if (isGone(e)) throw e;
    return isOutdatedApp(e) ? "app-outdated" : null;
  } finally { clearTimeout(timer); }
}

function settle(state: GuardState, press: PaymentPress): void {
  if (state.made) throw new PressStopped(`"${press.label}" was already tried once in this call and is not pressed again. Look at the page before anything else.`);
  if (!state.cleared(press)) { state.stopped = press; throw new PressStopped(); }
  state.made = press;
}

async function unreadable(state: GuardState, tab: Page | string, outdated: boolean): Promise<PaymentPress> {
  // The backend's address is the last one it was told, which the page may have
  // left since: the browser's own comes first.
  const url = await tabAddress(tab) || state.pageUrl();
  const { why } = pageUnread(state.sessionId, tab, url);
  if (outdated) return { label: "", names: [], why: why ?? "", unchecked: "app-outdated", pageUrl: url, ident: "", key: JSON.stringify([pageKeyOf(url), "app-outdated"]) };
  return {
    label: "", names: [], why: `${why ? `${why}, and ` : ""}what the press lands on could not be read`,
    pageUrl: url, ident: "", key: JSON.stringify([pageKeyOf(url), "unreadable"]),
  };
}

/** Where the tab has been, from the page that opened it on. */
async function stepsTo(tab: Page | string): Promise<TabStep[]> {
  const steps = await tabSteps(tab), opener = openerOf(tab);
  if (opener === undefined || steps.length === 0) return steps;
  return [{ id: OPENER_STEP, url: await tabAddress(opener), led: false, now: false }, { ...steps[0], led: true }, ...steps.slice(1)];
}

/** The read with what the page says of the payment, as it is at that moment. */
const andStated = (read: PressRead, stated: string): PressRead => `(keep) => { const facts = (${read})(keep); try { facts.stated = ${stated}; } catch (e) { facts.stated = ""; } return facts; }`;

/** Judge the press about to be made in `tab`; `read` reads what it lands on.
 *  Returns when it may be made, throws PressStopped when not. A click that
 *  only puts the cursor where text is about to be typed (`toType`) is no
 *  press when that is all the element does with it. */
async function judgePress(tab: Page | string, read: () => Promise<PressFacts | null>, toType = false): Promise<void> {
  const state = active.getStore();
  if (!state) return;
  if (state.stopped) throw new PressStopped();
  let steps: TabStep[], facts: Awaited<ReturnType<typeof readFacts>>;
  for (let looks = 1; ; looks++) {
    // Before the page is read: nothing is waited for after that.
    steps = await stepsTo(tab);
    noteSteps(state.sessionId, tab, steps);
    facts = await readFacts(read);
    if (looks > UNSETTLED_LOOKS || !facts || facts === "app-outdated" || !state.unsettled?.(facts)) break;
    await new Promise((resolve) => setTimeout(resolve, UNSETTLED_MS));
  }
  if (!facts || facts === "app-outdated") {
    settle(state, await unreadable(state, tab, facts !== null));
    return;
  }
  const known = notePage(state.sessionId, tab, facts, state.pageUrl(), steps);
  if (toType && facts.inert && !facts.link) return;
  const another = state.taken?.(facts) ?? null;
  const why = [another, paymentPressReason(facts, known)].filter(Boolean).join(", and ");
  if (!why) return;
  settle(state, {
    label: facts.label, names: facts.names, why, pageUrl: facts.url, ident: facts.ident, ...(facts.controls ? { controls: facts.controls } : {}), ...(facts.stated === undefined ? {} : { stated: facts.stated }),
    key: JSON.stringify([pageKeyOf(facts.url), facts.tag, facts.ident, facts.label, facts.formTo, facts.pressedFrame]),
    place: JSON.stringify([pageKeyOf(facts.url), facts.tag, facts.ident, facts.formTo, facts.pressedFrame]),
  });
  if (beginsPayment(facts)) notePaymentBegun(state.sessionId, facts.url);
}

/** A field is about to be filled without a press: nothing to judge, but a page
 *  that takes a card is remembered as if one had been made. */
export async function noteFill(tab: Page | string): Promise<void> {
  const state = active.getStore();
  if (!state || state.stopped) return;
  const read = pressOnFocus("space");
  const steps = await stepsTo(tab);
  const facts = await readFacts(() => (typeof tab === "string" ? readView(tab, read) : readPage(tab, read))).catch(() => null);
  if (facts && facts !== "app-outdated") notePage(state.sessionId, tab, facts, state.pageUrl(), steps);
}

/** The control a key would press now, as the look at the press will name it; null
 *  when that cannot be told, or is none. */
export async function controlInFocus(tab: Page | string, how: PressHow): Promise<ControlFacts | null> {
  const read = pressOnFocus(how);
  return (await (typeof tab === "string" ? readView(tab, read) : readPage(tab, read)))?.controls?.[0] ?? null;
}

/** Judge a press in the in-app view. */
export async function guardViewPress(viewId: string, read: PressRead, toType = false): Promise<void> {
  const state = active.getStore();
  if (state) await judgePress(viewId, () => readView(viewId, state.withStated ? andStated(read, state.withStated()) : read), toType);
}

/** Judge a press in external Chrome's page. */
export async function guardPagePress(page: Page, read: PressRead): Promise<void> {
  const state = active.getStore();
  if (state) await judgePress(page, () => readPage(page, state.withStated ? andStated(read, state.withStated()) : read));
}

/** What a key does to what has focus, or null when it presses nothing. */
export function pressingKey(press: Pick<KeyPress, "key" | "modifiers">): PressHow | null {
  if (press.key === "Space") return "space";
  if (press.key !== "Enter") return null;
  return press.modifiers.some((m) => m !== "shift") ? "enter-with-modifier" : "enter";
}

/** Accepting a page's own "are you sure": the page can't be read while its
 *  dialog is open, so it is judged by what the page was when the agent last
 *  pressed something there, and one it never did is unknown. What the dialog
 *  itself says can be a reason to ask, never one not to. Leaving a page and
 *  closing a notice commit nothing. */
export function guardDialogAccept(page: Page, dialog: { type: string; message: string }): void {
  const state = active.getStore();
  if (!state || dialog.type === "beforeunload" || dialog.type === "alert") return;
  if (state.stopped) throw new PressStopped();
  const pageUrl = state.pageUrl();
  const known = pageUnread(state.sessionId, page, pageUrl);
  const why = known.why ?? (state.saysMoney?.(dialog.message) ? "it asks to pay or names a sum of money" : null);
  if (known.read && !why) return;
  settle(state, {
    label: `OK to "${dialog.message.replace(/\s+/g, " ").trim().slice(0, 160)}"`,
    why: why ?? "the page asks for a yes, and what is on it can't be read until it has one",
    names: [], pageUrl, ident: "", key: JSON.stringify([pageKeyOf(pageUrl), "dialog", dialog.message]),
  });
}

/** Test seam. */
export const _resetPressGuardForTest = _resetPaymentMemoryForTest;

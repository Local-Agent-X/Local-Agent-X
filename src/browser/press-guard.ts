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
 * Only the browser tool's own actions run under a guard. A person's tap from
 * the phone or the live view is theirs and is not judged.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ElementHandle, Locator, Page } from "playwright";
import { asPressFacts, pageKeyOf, paymentPageReason, paymentPressReason, type PressFacts } from "./payment-page.js";
import { moneyHostOfUrl } from "../net/payment-companies.js";
import { pressOnElement, type PressHow } from "./payment-page-script.js";
import type { KeyPress } from "./key-press.js";

/** A press that waits for the owner. */
export interface PaymentPress {
  /** What the press is, for the card. */
  label: string;
  /** Why it is a payment step. */
  why: string;
  pageUrl: string;
  /** The element's id and name, beside its label. */
  ident: string;
  /** This press and no other: the page, the element and the reason. */
  key: string;
}

export interface PressGuard {
  sessionId: string;
  /** Where the backend last knew the page to be, for a page that won't say. */
  pageUrl: () => string;
  /** The owner has said yes to this press. */
  cleared: (press: PaymentPress) => boolean;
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

/** Reading the page must not hold a press up; past this it is unreadable. */
const READ_TIMEOUT_MS = 2_000;

const active = new AsyncLocalStorage<GuardState>();

/** The payment page a session was last seen on, why it is one, and where the
 *  backend had the page then. Kept while the agent stays on that address:
 *  what the page shows later can't take the reason back. */
const lastPaymentPage = new Map<string, { page: string; why: string; backendUrl: string }>();

export type GuardedRun<T> = { stopped: PaymentPress } | { stopped?: undefined; value: T; made?: PaymentPress };

/** Run one browser action under a guard. A stop wins over whatever the action
 *  returned or threw: a handler that caught it has still not pressed. */
export async function withPressGuard<T>(guard: PressGuard, run: () => Promise<T>): Promise<GuardedRun<T>> {
  const state: GuardState = { ...guard };
  try {
    const value = await active.run(state, run);
    return state.stopped ? { stopped: state.stopped } : { value, ...(state.made ? { made: state.made } : {}) };
  } catch (e) {
    if (state.stopped) return { stopped: state.stopped };
    throw e;
  }
}

async function readFacts(read: () => Promise<unknown>): Promise<PressFacts | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return asPressFacts(await Promise.race([
      read(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS); }),
    ]));
  } catch { return null; } finally { clearTimeout(timer); }
}

function settle(state: GuardState, press: PaymentPress): void {
  if (state.made) throw new PressStopped(`"${press.label}" was already tried once in this call and is not pressed again. Look at the page before anything else.`);
  if (!state.cleared(press)) { state.stopped = press; throw new PressStopped(); }
  state.made = press;
}

function unreadable(state: GuardState): PaymentPress | null {
  const url = state.pageUrl();
  const known = lastPaymentPage.get(state.sessionId);
  const company = moneyHostOfUrl(url);
  // The in-app view's address is the one it last reported, which may be behind
  // the page: only its having changed since says the payment page was left.
  const stillThere = known !== undefined && (known.page === pageKeyOf(url) || known.backendUrl === url);
  const why = stillThere ? known.why : company ? `it is on a page of ${company}, which holds or moves money` : null;
  if (!why) return null;
  return { label: "", why: `${why}, and what the press lands on could not be read`, pageUrl: url, ident: "", key: JSON.stringify([pageKeyOf(url), "unreadable"]) };
}

/** Judge the press about to be made; `read` runs the in-page script on what it
 *  lands on. Returns when it may be made, throws PressStopped when not. A
 *  click that only puts the cursor where text is about to be typed
 *  (`toType`) is no press when that is all the element does with it. */
async function judgePress(read: () => Promise<unknown>, toType = false): Promise<void> {
  const state = active.getStore();
  if (!state) return;
  if (state.stopped) throw new PressStopped();
  const facts = await readFacts(read);
  if (!facts) {
    const press = unreadable(state);
    if (press) settle(state, press);
    return;
  }
  const page = pageKeyOf(facts.url);
  const known = lastPaymentPage.get(state.sessionId);
  const pageReason = paymentPageReason(facts) ?? (known?.page === page ? known.why : null);
  if (pageReason) lastPaymentPage.set(state.sessionId, { page, why: pageReason, backendUrl: state.pageUrl() });
  else lastPaymentPage.delete(state.sessionId);
  if (toType && facts.inert) return;
  const why = paymentPressReason(facts, pageReason);
  if (!why) return;
  settle(state, {
    label: facts.label, why, pageUrl: facts.url, ident: facts.ident,
    key: JSON.stringify([page, facts.tag, facts.ident, facts.label, facts.formTo, facts.pressedFrame]),
  });
}

/** Judge a press by the script that reads what it lands on (the in-app view,
 *  and external Chrome where there is a point or a focus and no element). */
export async function guardScriptPress(script: string, run: (script: string) => Promise<unknown>, toType = false): Promise<void> {
  if (active.getStore()) await judgePress(() => run(script), toType);
}

/** What a key does to what has focus, or null when it presses nothing. */
export function pressingKey(press: Pick<KeyPress, "key" | "modifiers">): PressHow | null {
  if (press.key === "Space") return "space";
  if (press.key !== "Enter") return null;
  return press.modifiers.some((m) => m !== "shift") ? "enter-with-modifier" : "enter";
}

/** Click a Playwright element: the one judged is the one clicked, held by its
 *  handle, and re-read once if the page replaced it in between. */
export async function clickGuarded(loc: Locator, timeout: number): Promise<void> {
  if (!active.getStore()) { await loc.click({ timeout }); return; }
  for (let attempt = 0; ; attempt++) {
    const el = await loc.elementHandle({ timeout }) as ElementHandle<unknown>;
    try {
      await judgePress(() => el.evaluate(pressOnElement));
      await el.click({ timeout });
      return;
    } catch (e) {
      const replaced = !(e instanceof PressStopped) && !active.getStore()?.made && /not attached|detached/i.test((e as Error).message);
      if (!replaced || attempt > 0) throw e;
    } finally { await el.dispose().catch(() => { /* gone with its page */ }); }
  }
}

/** The same for a script in external Chrome's page. */
export function guardPagePress(page: Page, script: string): Promise<void> {
  return guardScriptPress(script, (s) => page.evaluate(s));
}

/** Accepting a page's own "are you sure": the page can't be read while its
 *  dialog is open, so it is judged by the page it is on. Leaving a page and
 *  closing a notice commit nothing. */
export function guardDialogAccept(dialog: { type: string; message: string }): void {
  const state = active.getStore();
  if (!state || dialog.type === "beforeunload" || dialog.type === "alert") return;
  if (state.stopped) throw new PressStopped();
  const press = unreadable(state);
  if (!press) return;
  const known = lastPaymentPage.get(state.sessionId);
  const label = `OK to "${dialog.message.replace(/\s+/g, " ").trim().slice(0, 160)}"`;
  settle(state, { ...press, label, why: known?.why ?? press.why, key: JSON.stringify([pageKeyOf(press.pageUrl), "dialog", dialog.message]) });
}

/** Test seam. */
export function _resetPressGuardForTest(): void { lastPaymentPage.clear(); }

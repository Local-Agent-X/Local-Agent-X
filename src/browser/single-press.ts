/**
 * One call presses a page once. A click that gave no answer is not a click that
 * missed: a confirm() holds the page until it is answered, a slow handler blocks
 * it for seconds, and the button was pressed all the same. Pressing again by
 * another way placed the order twice. So another way is tried only when it is
 * known that the first press never reached the page; otherwise the caller is
 * told what is known, and to look before anything else.
 *
 * What is known comes from the engine. External Chrome's (Playwright) log of a
 * failed click says whether it got as far as pressing (`clickNeverReached`): it
 * checks that the element is visible, still and uncovered first, and a click
 * that fails there was never made. It cannot be called off while it checks, so
 * it is given its time in short turns, and each has ended, one way or the other,
 * before anything is said of it. A press by coordinates or a key has no checks:
 * once given to the engine it is sent, and nothing more is known of it until the
 * page answers.
 *
 * A dialog says nothing by itself: a page opens them for reasons of its own. It
 * is the answer to a press only when the press was made; when none was, none is
 * made while the dialog is open.
 *
 * And a call presses only while it is the one being waited for: not after its
 * time ran out or it was stopped, when the agent has been told that it failed
 * and may already be trying again (`runAsPressingCall`, checked right before
 * every press on both engines).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Page } from "playwright";
import { currentApprovalWaitMs } from "../approval-wait.js";
import { bridgeRemainingMs } from "./bridge-deadline.js";
import { pendingDialogs } from "./dialog-queue.js";
import { mayTick } from "./name-marks.js";
import type { ControlFacts } from "./control-facts.js";
import { formatDialogs, sanitizeText } from "./observation-format.js";
import { pressesAreJudged } from "./press-watch.js";
import { quotedName, shownName } from "../tool-execution/card-words.js";

/** What became of a press. `dialog`: it was made, and a dialog is open.
 *  `unclear`: it was sent, a dialog is open, and which came first is not known.
 *  `unanswered`: it was sent, and the page has said nothing since. `unsure`: it
 *  was sent, and nobody has said that it arrived. */
export type PressReach = "landed" | "dialog" | "unclear" | "unanswered" | "unsure";

/** The press was sent and what it was for did not come of it; no other way may be tried. */
export class PressedInVain extends Error {}

/** Nothing was pressed, and why. Only for want of `time` may another way still try. */
export class NotPressed extends Error {
  constructor(readonly why: "time" | "dialog" | "ended" | "unusable" | "changed", message: string) { super(message); }
}

// ── The call a press belongs to ──

/** Whether a call pressed anything: `unsure` when a press was sent and it is not
 *  known to have reached the page. */
export type CallPress = "none" | "sure" | "unsure";
interface PressingCall { startedAt: number; limitMs: number; waitedBefore: number; signal?: AbortSignal; press: CallPress; asNamed?: boolean; approved?: Approved; judged?: ControlFacts; asks?: (control: ControlFacts) => boolean; pays?: (control: ControlFacts) => boolean; ticks?: boolean; seen?: string }
const currentCall = new AsyncLocalStorage<PressingCall>();

/** Run one tool call whose presses end with it: after `limitMs` (0: no limit; the
 *  user's time at an approval card is not counted) or `signal`, none is made. */
export function runAsPressingCall<T>(limitMs: number, signal: AbortSignal | undefined, run: (pressed: () => CallPress) => Promise<T>): Promise<T> {
  const call: PressingCall = { startedAt: Date.now(), limitMs, waitedBefore: currentApprovalWaitMs(), signal, press: "none" };
  return currentCall.run(call, () => run(() => call.press));
}

/** Records that a press was sent, for what the call says of itself afterwards. */
export function markPress(press: CallPress): void {
  const call = currentCall.getStore();
  if (call) call.press = press;
}

/** What a person's yes on a card was for. No `control`: what the press takes was
 *  not known then. `plain`: it was no control, or none was found by the agent's
 *  words or its selector. `money`: they were told that it may pay. `page`: where
 *  it was. `byKey`: a key goes to whatever has focus, and `control` is the one the
 *  card names, not one the press was seen to take. */
interface Approved { control?: ControlFacts; plain: boolean; money: boolean; page?: string; byKey?: boolean }

/** What advertising and mailing tools add to an address to follow a visitor. A name
 *  that is not here counts as part of the address: it may say which item it is. */
const FOLLOWS_VISITORS = /^(?:utm_\w+|gclid|gclsrc|gbraid|wbraid|dclid|fbclid|msclkid|ttclid|twclid|li_fat_id|igshid|yclid|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi|mkt_tok)$/i;
/** An app's route after the #, and not the name of a place in the page. */
const isRoute = (hash: string): boolean => /[/=?&]/.test(hash.replace(/:~:.*$/, ""));

/** The page a yes is for: its whole address but a place in it, which is kept where
 *  an app holds its route there, and but what only follows the visitor. */
export function pageOf(url: string): string {
  try {
    const { origin, pathname, search, hash } = new URL(url);
    const asked = search.slice(1).split("&").filter((part) => part !== "" && !FOLLOWS_VISITORS.test(part.split("=")[0])).join("&");
    return `${origin}${pathname}${asked ? `?${asked}` : ""}${isRoute(hash) ? hash : ""}`;
  } catch { return url; }
}

const named = (name: string): ControlFacts => ({ name, tag: "", type: "", role: "" });
/** What a press on it is read to land on: of a ref, itself (control-facts.ts). */
const landsOn = (control: ControlFacts): ControlFacts[] => control.pressed ?? [control];

/** What tells a control from the others of its name on the page; null when it has none. */
export function amongAlike(control: ControlFacts | null): unknown {
  const one = control && (landsOn(control)[0] ?? control);
  return one && (one.alike ?? 1) > 1 ? [one.row, one.nth] : null;
}

/** Records that a person said yes to this call's press on a card. The yes was for
 *  the control named there, so none that is another is pressed for it. `control`:
 *  the one the press takes, or the words it is to be found by (`plain`). */
export function approvedAsNamed(control?: ControlFacts | string, plain = false, money = false, on: { url?: string; byKey?: boolean } = {}): void {
  const call = currentCall.getStore();
  if (!call) return;
  const lands = typeof control === "object" ? landsOn(control) : [];
  const approved: Approved = typeof control === "object"
    ? { control: lands[0] ?? named(control.name), plain: !lands.some((one) => !one.weak), money }
    : { ...(control === undefined ? {} : { control: named(control) }), plain, money };
  Object.assign(call, { asNamed: true, seen: undefined, approved: { ...approved, ...(on.url ? { page: pageOf(on.url) } : {}), ...(on.byKey ? { byKey: true } : {}) } });
}

/** What a gate that let the call through without a card had judged (`judged`: the
 *  control, null when it found none), and how it judges another: `pays` when it
 *  would ask as about money, `asks` when about anything else. */
export function judgedForPress(judged: ControlFacts | null, asks: (control: ControlFacts) => boolean, pays: (control: ControlFacts) => boolean = () => false): void {
  const call = currentCall.getStore();
  if (call) Object.assign(call, { judged: judged ? landsOn(judged)[0] ?? judged : undefined, asks, pays });
}

/** Whether a press has to say which control it takes (`checkTaken`). */
export const pressIsJudged = (): boolean => { const call = currentCall.getStore(); return !!call && (call.approved?.control !== undefined || call.asks !== undefined); };

const flat = (name: string): string => name.replace(/\s+/g, " ").trim().toLowerCase();
export const sameName = (a: string, b: string): boolean => flat(a) === flat(b);

/** The control's name was seen to be a clock, which goes on by itself. */
export function noteTicking(): void {
  const call = currentCall.getStore();
  if (call) call.ticks = true;
}

/** Whether the control has another number in its name than the one the owner said
 *  yes to, and it is not known yet whether that is a clock: it is looked at again
 *  (press-guard.ts `unsettled`), and is one when the number changes once more. */
export function mayBeClock(controls: readonly ControlFacts[] | null): boolean {
  const call = currentCall.getStore(), was = call?.approved?.control?.name, now = controls?.[0]?.name;
  if (!call || call.ticks || was === undefined || now === undefined || !mayTick(was, now)) return false;
  call.seen ??= now;
  call.ticks = call.seen !== now;
  return !call.ticks;
}

/** Two of one name on a page are told apart by the text of their rows, then by
 *  which it is of those in one row, then by their identifiers. */
function sameOfAlike(a: ControlFacts, b: ControlFacts): boolean {
  if (Math.max(a.alike ?? 1, b.alike ?? 1) < 2) return true;
  if (a.row === undefined || b.row === undefined) return a.ids?.id !== undefined && a.ids.id === b.ids?.id;
  if (a.row !== b.row || (a.nth !== undefined && b.nth !== undefined && a.nth !== b.nth)) return false;
  return !a.ids?.id || !b.ids?.id || a.ids.id === b.ids.id;
}

/** The same control, as far as both reads can say: by its whole name, the frame it
 *  is in and what tells it from others of its name; one without a name by what it is
 *  and holds. */
function sameControl(a: ControlFacts, b: ControlFacts): boolean {
  const called = (was: string, now: string): boolean => sameName(was, now) || (currentCall.getStore()?.ticks === true && mayTick(was, now));
  if (!called(a.name, b.name) || (a.wholeName && b.wholeName && !called(a.wholeName, b.wholeName))) return false;
  if ((a.frameAt && b.frameAt && pageOf(a.frameAt) !== pageOf(b.frameAt)) || !sameOfAlike(a, b)) return false;
  return flat(a.name) !== "" || a.mark === undefined || b.mark === undefined || a.mark === b.mark;
}
const isPlain = (controls: readonly ControlFacts[]): boolean => !controls.some((control) => !control.weak);

/**
 * Whether the control a press takes is still the one it was meant for. `controls`
 * is that control (a label with its field), empty for plain text, null when it
 * could not be read.
 *
 * One that is not the one the owner said yes to, or that came or changed after the
 * gates looked and they would ask about, is not pressed as it is; nor is the same
 * button of another page. Where the yes was given before any control was found, what
 * is there now is judged as if it were first seen. When it may pay
 * the answer is why, and the owner is asked anew at once; any other throws
 * NotPressed, and the agent looks again (the owner, 2026-12-28).
 */
export function whatChanged(controls: readonly ControlFacts[] | null, url?: string): string | null {
  const call = currentCall.getStore();
  if (!call) return null;
  const now = controls?.[0]?.name ? `"${sanitizeText(controls[0].name)}"` : "something else";
  const pressed = (controls ?? []).filter((one) => one.weak !== "beside");
  const wouldAsk = (): boolean => pressed.some((one) => call.asks?.(one) || call.pays?.(one));
  if (call.asNamed) {
    const { control, plain, money, page, byKey } = call.approved!;
    const stops = (what: string): never => {
      throw new NotPressed("changed", `Nothing was pressed: ${what}, and this would now press ${now}. ` +
        "Look at the page again; if that is what is wanted, press it, and the user is asked anew.");
    };
    const yes = control?.name ? `"${sanitizeText(control.name)}"` : "it";
    if (page && url && pageOf(url) !== page) {
      return money ? `the page is no longer the one you said yes on (${shownName(page)})` : stops(`the browser has moved to another page since the user approved pressing ${yes}`);
    }
    if (!control || byKey) {
      if (control && controls?.some((one) => sameControl(control, one))) return null;
      // What it lands on can't be told: no more than when nothing was known.
      const unknown = plain && controls === null;
      if (!unknown && !wouldAsk()) return null;
      return money ? "what it lands on was not there, or not known, when you said yes" : stops(`the user approved pressing ${yes} before what it lands on was known`);
    }
    if ((plain && controls && isPlain(controls)) || controls?.some((one) => sameControl(control, one))) return null;
    if (money) return control.name ? `it is no longer the ${quotedName(control.name)} you said yes to` : "it is no longer what you said yes to";
    return stops(`the page has changed since the user approved pressing "${sanitizeText(control.name)}"`);
  }
  const { judged, pays, asks } = call;
  // It may be an order button, and nobody can say.
  if (controls === null) return pays ? "what it presses could not be told" : null;
  if (judged && controls.some((one) => sameControl(judged, one))) return null;
  if (pays && pressed.some(pays)) return "it came, or changed, just before the press, and may place an order by its name";
  if (asks && pressed.some(asks)) {
    throw new NotPressed("changed", `Nothing was pressed: this would press ${now}, which was not there${judged === undefined ? "" : ` (it was "${sanitizeText(judged.name)}")`} when the call was checked, ` +
      "and pressing it needs the user's yes. Look at the page again; if it is what is wanted, call again, and the user is asked.");
  }
  return null;
}

/** Whether the yes to a press that may pay was to this one: the control on the
 *  card, or plain text for plain text. Null when what it was to is not known by
 *  more than the card's own words (a key goes to whatever has focus). */
export function isApprovedToPay(controls: readonly ControlFacts[] | undefined, url?: string): boolean | null {
  const approved = currentCall.getStore()?.approved;
  if (!approved?.money || (approved.page && url && pageOf(url) !== approved.page)) return false;
  if (!approved.control && !approved.plain) return null;
  if (!controls) return false;
  const { control, plain } = approved;
  return (plain && isPlain(controls)) || (control !== undefined && controls.some((one) => sameControl(control, one)));
}

/** The same as soon as the control is found; undefined for plain text. One that
 *  may pay goes on to the check at the press, which asks (press-guard.ts); where
 *  no press is judged nobody would, and it ends here. */
export function checkTaken(control: ControlFacts | undefined): void {
  const why = whatChanged(control ? landsOn(control) : []);
  if (why && !pressesAreJudged()) throw new NotPressed("changed", `Nothing was pressed: ${why}. Look at the page again.`);
}

export const approvedAsNamedOnly = (): boolean => currentCall.getStore()?.asNamed === true;

/** Whether only a control still called what the yes named may be looked for. One
 *  that may pay is found under its new name too: the owner is asked about that. */
export const onlyAsNamed = (): boolean => { const call = currentCall.getStore(); return call?.asNamed === true && !(call.approved?.money && pressesAreJudged()); };

/** The owner has said yes to a press that may pay, and is asked again when it would
 *  now be another: a control of a similar name may be found, and is put to them. */
export const asksAboutAnother = (): boolean => approvedAsNamedOnly() && !onlyAsNamed();

/** Kept back for reading the page after a press, out of the call's time. */
const AFTER_PRESS_MS = 4_000;
/** Kept back from the ways that wait for the control, for the last one, which does not. */
const LAST_WAY_MS = 1_000;
const LEAST_PRESS_MS = 500;
/** One turn of the engine's click. */
const TURN_MS = 2_000;
/** Lets the engine's own time limit speak first: its log says how far it got. */
const ENGINE_GRACE_MS = 2_000;
/** How long the page is given to answer a press the engine puts no limit on. */
const ANSWER_MS = 8_000;
const LOOK_MS = 12_000;

function timeLeft(): number {
  const call = currentCall.getStore();
  const ofCall = call && call.limitMs > 0 ? call.startedAt + call.limitMs + currentApprovalWaitMs() - call.waitedBefore - Date.now() : Infinity;
  return Math.min(ofCall, bridgeRemainingMs() ?? Infinity);
}

/** Whether the call still has time for another try. */
export const timeForAnotherTry = (): boolean => timeLeft() - AFTER_PRESS_MS >= LEAST_PRESS_MS && !currentCall.getStore()?.signal?.aborted;

/** How long the page may be waited for after a press, `most` at the longest. */
export const timeToWait = (most: number): number => Math.max(LEAST_PRESS_MS, Math.min(most, timeLeft() - AFTER_PRESS_MS));

/** Checked right before a press: the time it may take, `most` at the longest.
 *  Throws NotPressed when it may not be made at all. */
export function timeToPress(most: number, page: Page | null = null, keptBack = 0): number {
  if (currentCall.getStore()?.signal?.aborted || timeLeft() <= 0) throw new NotPressed("ended", "Nothing was pressed: the call had ended before it got that far.");
  if (page && pendingDialogs(page).length > 0) throw dialogFirst(page);
  if (attempt.getStore()?.givenUp) throw new NotPressed("ended", "Nothing was pressed: the attempt had been given up.");
  const ms = Math.min(most, timeLeft() - AFTER_PRESS_MS - keptBack);
  if (ms < LEAST_PRESS_MS) throw new NotPressed("time", "Nothing was pressed: no time was left for it.");
  return ms;
}

/** Checked once more when what the press lands on has been judged, which takes a
 *  moment: it may still be made. Nothing is waited for after this. */
export function stillToPress(page: Page | null = null): void {
  if (currentCall.getStore()?.signal?.aborted || timeLeft() <= 0 || attempt.getStore()?.givenUp) throw new NotPressed("ended", "Nothing was pressed: the call had ended before it got that far.");
  if (page && pendingDialogs(page).length > 0) throw dialogFirst(page);
}

const dialogFirst = (page: Page): NotPressed => new NotPressed("dialog",
  "Nothing was pressed: a dialog is open and holds the page. It is the page's own, not an answer to this press. Answer it first, then look at the page and press again if that is still right.\n\n" +
  formatDialogs(pendingDialogs(page)));

// ── Waiting for the page ──

type Settled<T> = { value: T } | { dialog: true } | { late: true };

/** What `start` comes to, unless a dialog opens on the page (while `heed` says
 *  it matters) or `ms` pass first. */
async function untilAnswered<T>(page: Page, start: () => Promise<T>, ms: number, heed: () => boolean = () => true, open = pendingDialogs(page).length): Promise<Settled<T>> {
  const work = start();
  let poll: ReturnType<typeof setInterval> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then((value) => ({ value })),
      new Promise<Settled<T>>((resolve) => {
        poll = setInterval(() => { if (pendingDialogs(page).length > open && heed()) resolve({ dialog: true }); }, 50);
        if (Number.isFinite(ms)) timer = setTimeout(() => resolve({ late: true }), ms);
      }),
    ]);
  } finally {
    clearInterval(poll);
    clearTimeout(timer);
    work.catch(() => { /* settles once the page answers; its press is accounted for */ });
  }
}

/** One attempt at a press, from finding the control on. */
interface Attempt { pressing: boolean; pressed: boolean; givenUp: boolean }
const attempt = new AsyncLocalStorage<Attempt>();

/** Runs an attempt so that a dialog which opens before it pressed ends it: it is
 *  given up (a step that hangs behind the dialog finds that out when it comes to
 *  press) and NotPressed is thrown. */
export async function attemptPress<T>(page: Page, run: () => Promise<T>): Promise<T> {
  const state: Attempt = { pressing: false, pressed: false, givenUp: false };
  const outcome = await attempt.run(state, () => untilAnswered(page, run, Infinity, () => !state.pressing && !state.pressed, 0));
  if ("value" in outcome) return outcome.value;
  state.givenUp = true;
  throw dialogFirst(page);
}

function setPressing(pressing: boolean): void {
  const state = attempt.getStore();
  if (state) state.pressing = pressing;
}

function sent(press: "sure" | "unsure"): void {
  const state = attempt.getStore();
  if (state) state.pressed = true;
  markPress(press);
}

// ── The presses ──

const PERFORMING = "performing click action";

/**
 * Whether Playwright's own log of a failed click says it never pressed. It logs
 * "performing click action" as it presses; a press its interceptor then finds
 * would hit something else is kept from the page ("intercepts pointer events").
 * An error with no log says nothing, and is not taken for a miss.
 */
export function clickNeverReached(error: unknown): boolean {
  const message = String((error as Error | undefined)?.message ?? "");
  const log = message.indexOf("Call log:");
  if (log < 0) return false;
  const pressed = message.lastIndexOf(PERFORMING);
  return pressed < log || message.indexOf("intercepts pointer events", pressed) > 0;
}

/** The element was taken out of the page before it was pressed: waiting for it does not help, looking again may. */
export function elementGone(error: unknown): boolean {
  const message = String((error as Error | undefined)?.message ?? "");
  return message.includes("not attached to the DOM") && !message.includes(PERFORMING);
}

/** Playwright's click, for up to `most` ms. Throws only when it surely never
 *  pressed and no longer can. */
export async function pressByClick(page: Page, most: number, click: (timeout: number) => Promise<void>): Promise<PressReach> {
  const until = Date.now() + most;
  let miss: unknown;
  for (;;) {
    const left = until - Date.now();
    if (miss && left < LEAST_PRESS_MS) throw miss;
    const time = timeToPress(left, page, LAST_WAY_MS);
    const turn = time - TURN_MS < LEAST_PRESS_MS ? time : TURN_MS;
    setPressing(true);
    try {
      const failed = await Promise.race([
        click(turn).then(() => null, (e: unknown) => ({ e })),
        new Promise<{ e: unknown }>((resolve) => { setTimeout(() => resolve({ e: null }), turn + ENGINE_GRACE_MS).unref?.(); }),
      ]);
      if (failed === null) { sent("sure"); return "landed"; }
      if (elementGone(failed.e)) throw failed.e;
      if (!clickNeverReached(failed.e)) {
        const made = String((failed.e as Error | null)?.message ?? "").includes(PERFORMING);
        sent(made ? "sure" : "unsure");
        if (pendingDialogs(page).length > 0) return made ? "dialog" : "unclear";
        return made ? "unanswered" : "unsure";
      }
      miss = failed.e;
    } finally { setPressing(false); }
  }
}

/** Covered, moving, off or not drawn yet: what a control may still come out of. */
const mayPass = (error: unknown): boolean => !elementGone(error) && /timeout|call log:|not visible|not ready/i.test(String((error as Error | undefined)?.message ?? ""));

/** Gets a control ready to be pressed, in the same short turns, for up to `most`
 *  ms. Nothing is pressed here, so whatever goes wrong is a miss. */
export async function inTurns<T>(page: Page, most: number, ready: (timeout: number) => Promise<T>): Promise<T> {
  const until = Date.now() + most;
  let miss: unknown;
  for (;;) {
    const left = until - Date.now();
    if (miss && left < LEAST_PRESS_MS) throw miss;
    const time = timeToPress(left, page, LAST_WAY_MS);
    const turn = time - TURN_MS < LEAST_PRESS_MS ? time : TURN_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([ready(turn), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the control was not ready in time")), turn + ENGINE_GRACE_MS); timer.unref?.(); })]);
    } catch (e) {
      if (!mayPass(e)) throw e;
      miss = e;
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    } finally { clearTimeout(timer); }
  }
}

/** The mouse button down and up on a control that was ready and judged a moment
 *  ago. Once it is down the press is made, whatever the page says of it. */
export async function pressMouse(page: Page, press: () => Promise<void>): Promise<PressReach> {
  stillToPress(page);
  sent("sure");
  const outcome = await untilAnswered(page, press, ANSWER_MS).catch(() => null /* the press closed its page */);
  return outcome && "late" in outcome ? "unanswered" : outcome && "dialog" in outcome ? "dialog" : "landed";
}

/** Input the engine sends without checks: a key held `heldMs`, a click at a point.
 *  `atPoint`: what lies at the point may not be the control, so the call is never
 *  sure to have pressed it. */
export async function pressBlind(page: Page, press: () => Promise<void>, { heldMs = 0, atPoint = false } = {}): Promise<PressReach> {
  timeToPress(ANSWER_MS, page);
  sent("unsure");
  const outcome = await untilAnswered(page, () => press().then(() => { if (!atPoint) markPress("sure"); }), heldMs + ANSWER_MS).catch(() => null);
  return outcome === null || "late" in outcome ? "unanswered" : "dialog" in outcome ? "unclear" : "landed";
}

/** `work` after a press, for up to `ms`: null when it did not come, "dialog" when one opened. */
export async function afterPress<T>(page: Page, work: Promise<T>, ms: number): Promise<T | "dialog" | null> {
  const outcome = await untilAnswered(page, () => work, ms, undefined, 0).catch(() => null);
  if (!outcome || "late" in outcome) return null;
  return "value" in outcome ? outcome.value : "dialog";
}

// ── What the agent is told ──

/** A press whose effect the agent cannot be shown. */
export function unseenPress(page: Page | null, what: string, reach: PressReach): string {
  if (page && (reach === "dialog" || reach === "unclear")) {
    const known = reach === "dialog"
      ? "The press was made, and a dialog is open on the page: answer the dialog, do not press again."
      : "The press was sent and a dialog is open on the page. It is not known whether the press opened it, or whether the press has reached the page yet. " +
        "Answer the dialog, then look at the page: do not press again before you know what it did.";
    return `${what}\n${known}\n\n${formatDialogs(pendingDialogs(page))}`;
  }
  return `${what}\nThe press was sent, and the page has not answered since, so its effect is unknown. Do NOT press it again: that could do it twice. ` +
    "Look at the page first (observe or screenshot) and find out whether it did what it was for.";
}

/** The result text after a press: the page as `look` reads it, or, when the page
 *  does not let itself be read, what is known. Never throws: a press that was
 *  sent must not come back as one that failed. */
export async function reportPress(page: Page, reach: PressReach, what: string, look: () => Promise<string>): Promise<string> {
  if (reach === "dialog" || reach === "unclear") return unseenPress(page, what, reach);
  try {
    const seen = await untilAnswered(page, look, Math.max(LEAST_PRESS_MS, Math.min(LOOK_MS, timeLeft() - LEAST_PRESS_MS)), undefined, 0);
    if ("value" in seen) return reach === "unsure" ? `${seen.value}\n\nIt is not known whether the press reached the page: find out from what it shows before you press again.` : seen.value;
    return unseenPress(page, what, !("dialog" in seen) ? "unanswered" : reach === "landed" ? "dialog" : "unclear");
  } catch { return unseenPress(page, what, "unanswered"); /* the page is gone, blocked or moving on */ }
}

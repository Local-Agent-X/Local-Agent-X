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
import { pendingDialogs } from "./dialog-handler.js";
import type { ControlFacts } from "./control-facts.js";
import { formatDialogs, sanitizeText } from "./observation-format.js";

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
interface PressingCall { startedAt: number; limitMs: number; waitedBefore: number; signal?: AbortSignal; press: CallPress; asNamed?: boolean; approved?: { name: string; words: boolean }; judged?: string; asks?: (control: ControlFacts) => boolean }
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

/** Records that a person said yes to this call's press on a card. The yes was for
 *  the control named there, so none that is called something else is pressed.
 *  `name`: what the control the press takes was called; `words`: none was found
 *  then, and the yes was for the agent's words. */
export function approvedAsNamed(name?: string, words = false): void {
  const call = currentCall.getStore();
  if (call) Object.assign(call, { asNamed: true, approved: name === undefined ? undefined : { name, words } });
}

/** What a gate that let the call through without a card had judged (`judged`: the
 *  control's name, undefined when it found none), and how it judges another. */
export function judgedForPress(judged: string | undefined, asks: (control: ControlFacts) => boolean): void {
  const call = currentCall.getStore();
  if (call) Object.assign(call, { judged, asks });
}

/** Whether a press has to say which control it takes (`checkTaken`). */
export const pressIsJudged = (): boolean => { const call = currentCall.getStore(); return !!call && (call.approved !== undefined || call.asks !== undefined); };

const flat = (name: string): string => name.replace(/\s+/g, " ").trim().toLowerCase();

/** Checked right before a press, with the control it is about to take; undefined
 *  for plain text. Throws NotPressed when the yes was for another, or when it is
 *  not the one the gates judged and they would ask about it: it came, or changed,
 *  between their look and the press. */
export function checkTaken(control: ControlFacts | undefined): void {
  const call = currentCall.getStore();
  if (!call) return;
  const now = control?.name ? `"${sanitizeText(control.name)}"` : "something else";
  if (call.asNamed) {
    const approved = call.approved;
    if (!approved || (approved.words && !control) || (control && flat(control.name) === flat(approved.name))) return;
    throw new NotPressed("changed", `Nothing was pressed: the page has changed since the user approved pressing "${sanitizeText(approved.name)}", and this would now press ${now}. ` +
      "Look at the page again; if that is what is wanted, press it, and the user is asked anew.");
  }
  if (!control || !call.asks || control.name === call.judged || !call.asks(control)) return;
  throw new NotPressed("changed", `Nothing was pressed: this would press ${now}, which was not there${call.judged === undefined ? "" : ` (it was "${sanitizeText(call.judged)}")`} when the call was checked, ` +
    "and pressing it needs the user's yes. Look at the page again; if it is what is wanted, call again, and the user is asked.");
}
export const approvedAsNamedOnly = (): boolean => currentCall.getStore()?.asNamed === true;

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

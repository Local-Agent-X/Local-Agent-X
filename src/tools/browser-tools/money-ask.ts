/**
 * The one card for a browser press that spends money, and what stands in for
 * it when nobody is there: the call left in the owner's inbox as a money
 * draft. Shared by the order button (purchase-guard.ts) and every other
 * payment press (money-press-gate.ts), so both ask the same way: each time,
 * whatever the profile, in command too.
 *
 * One press is one card (`askAboutPress`): whatever else the same press asks for
 * stands on it (`Beside`), and for a personal agent it says how much, who is paid
 * and what for (stated-payment.ts). A yes is to that press as the card had it: what
 * the page says of the payment is read again when it is given, and one from the
 * inbox counts only while the item's press and payment are still the ones here.
 */
import type { ServerEvent, ToolResult } from "../../types.js";
import { getApprovalManager } from "../../approval-manager.js";
import { blocked, declined, needsUser } from "../result-helpers.js";
import { toolCallIdOf, unattendedCall, userGrantOf, withoutInternalArgs } from "../../tool-execution/internal-args.js";
import type { AskRecord } from "../../tool-execution/owner-yes.js";

export interface MoneyAsker {
  args: Record<string, unknown>;
  sessionId: string;
  onEvent: ((e: { type: string; [k: string]: unknown }) => void) | undefined;
  /** What the page says of the payment a press on this button makes, as
   *  sentences for the card; absent where the card leaves it to the page. */
  stated?: (button: string) => Promise<string>;
}

/** What stands on a money card beside the money. */
export interface Beside {
  /** What the page says of the payment, or "". */
  stated: string;
  /** What else the press would do that is asked about, and why. */
  also?: { asks: readonly AskRecord[]; says: string };
}
export const NOTHING_BESIDE: Beside = { stated: "" };
/** A sentence of a card with a space after it, or nothing. */
export const spaced = (sentence: string): string => (sentence ? `${sentence} ` : "");

export interface MoneyQuestion {
  toolName: string;
  /** What the yes has to answer: money, and anything else that stands. */
  asks: readonly AskRecord[];
  /** What is asked, in the owner's words. */
  ask: string;
  /** "Approve only if …"; absent when `ask` says it. */
  onlyIf?: string;
  /** What the card lists. */
  card: Record<string, unknown>;
  /** Why the call waits, for a run that can't ask. */
  waits: string;
  /** What such a run should tell the owner. */
  ready: string;
  declined: string;
}

/** The site a card names, for the person reading it. */
export function siteNameOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, "") || "this site"; } catch { return "this site"; }
}

/** Null when the owner said yes; else the result to hand back. */
export async function askForMoney({ args, sessionId, onEvent }: MoneyAsker, q: MoneyQuestion): Promise<ToolResult | null> {
  if (!onEvent || unattendedCall(args)) {
    return needsUser(blocked(`BLOCKED: ${q.waits}`, {
      layer: "browser-purchase", browserStatus: "approval-required", recovery: `This run cannot ask the user. ${q.ready}`,
    }), q.ask, q.asks);
  }
  const outcome = await getApprovalManager().requestApprovalDetailed({
    toolName: q.toolName,
    toolCallId: toolCallIdOf(args) ?? `${q.toolName}-${sessionId}`,
    sessionId,
    context: q.onlyIf ? `${q.ask} ${q.onlyIf}` : q.ask,
    args: q.card,
    alwaysAsk: true,
    // Money: Agent in Command still asks (Peter, 2026-12-06).
    asks: q.asks,
    action: q.ask,
    emit: onEvent as (event: ServerEvent) => void,
  });
  return outcome.approved ? null : declined(
    `${q.declined} Do not press it another way. Ask them what they want.`,
    { layer: "browser-purchase", browserStatus: "declined" },
  );
}

/** What an inbox item asked about: the call, and the press and payment it named.
 *  A yes given after a restart finds none here and is asked again. */
const waiting = new Map<string, string>();
const MOST_WAITING = 500;

function callKey({ args, sessionId }: MoneyAsker): string {
  const given = Object.entries(withoutInternalArgs(args)).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([sessionId, given]);
}

function rememberWaiting(call: string, press: string): void {
  waiting.delete(call);
  waiting.set(call, press);
  if (waiting.size > MOST_WAITING) waiting.delete(waiting.keys().next().value!);
}

/** The yes from the inbox to this very press, taken once. */
function answeredInInbox(asker: MoneyAsker, asks: readonly AskRecord[], press: string): boolean {
  const call = callKey(asker);
  if (waiting.get(call) !== press || userGrantOf(asker.args, asks) === undefined) return false;
  waiting.delete(call);
  return true;
}

/** A page that offers something else each time it is asked about is not chased
 *  past this many cards. */
export const MOST_CARDS = 3;

export const keptChanging = (): ToolResult => blocked("BLOCKED: the page kept changing what would be pressed while the user was being asked, so nothing was pressed.", {
  layer: "browser-purchase", browserStatus: "page-changed", recovery: "Look at the page again and press the control you mean by its ref.",
});

/** Ask about one press. `key` is that press and no other, `button` what it is
 *  called. Null on the owner's yes; else the result to hand back. */
export async function askAboutPress(asker: MoneyAsker, press: { key: string; button: string }, question: (stated: string) => MoneyQuestion): Promise<ToolResult | null> {
  const read = async (): Promise<string> => await asker.stated?.(press.button) ?? "";
  let stated = await read();
  for (let cards = 0; cards < MOST_CARDS; cards++) {
    const asked = question(stated), exactly = JSON.stringify([press.key, stated]);
    if (answeredInInbox(asker, asked.asks, exactly)) return null;
    const no = await askForMoney(asker, asked);
    if (no) {
      if (no.metadata?.needsUser) rememberWaiting(callKey(asker), exactly);
      return no;
    }
    const now = await read();
    if (now === stated) return null;
    stated = now;
  }
  return keptChanging();
}

/** Test seam. */
export function _resetWaitingPressesForTest(): void { waiting.clear(); }

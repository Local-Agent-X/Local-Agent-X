/**
 * The one gate for a browser press that spends money, for every session and
 * both browsers.
 *
 * Before the action, by name: an order button or one the app cannot read on a
 * page that takes a card (purchase-guard.ts), and for a personal agent a control
 * named as paying (agent-gates.ts). Names only ever add a reason to ask.
 *
 * At the press, by facts: the action runs under browser/press-guard.ts, which
 * stops it when the element it is about to press is a payment step whatever
 * it is called. Then the owner is asked about that press, and on their yes
 * the action runs again with it cleared.
 *
 * A yes covers one press, of the button that was on the card. The same button is
 * not asked about twice, whichever of the two asked. When the page has put another
 * in its place by the time it is pressed, that is a new question, at once, and so
 * is an order button that came after the names were read
 * (browser/single-press.ts `whatChanged`). A yes to acting on a financial page
 * (gates.ts) covers the button it was given for, and the payment the page had then.
 *
 * A personal agent's paying press is one card about the money, never two: the
 * money card says how much, who is paid and what for (stated-payment.ts), and
 * whatever else its rules ask about in the same press.
 */
import type { ToolResult } from "../../types.js";
import { boundAgentBrowser } from "../../session/agent-binding.js";
import type { ControlFacts } from "../../browser/control-facts.js";
import { paidBefore } from "../../browser/payment-memory.js";
import { sumsIn } from "../../browser/payment-stated.js";
import { withPressGuard, type PaymentPress } from "../../browser/press-guard.js";
import { amongAlike, approvedAsNamed, isApprovedToPay, mayBeClock, pageOf, sameName, whatChanged, type CallPress } from "../../browser/single-press.js";
import { shownName, quotedName } from "../../tool-execution/card-words.js";
import { besideMoney, namesPaying, withRecovered, type AgentLook } from "./agent-gates.js";
import { cardName } from "./card-name.js";
import { askAboutPress, keptChanging, MOST_CARDS, NOTHING_BESIDE, siteNameOf, spaced, _resetWaitingPressesForTest, type Beside, type MoneyAsker, type MoneyQuestion } from "./money-ask.js";
import { bindYes, controlOfCall, NO_READS, pressesByKey, type PressReads } from "./pressed-control.js";
import { pressTargetOf } from "./press-target.js";
import { namesAnOrder, noteOrderClick, orderLabel, orderQuestion, purchaseGate, type OrderGate } from "./purchase-guard.js";

/** The owner's yes given by name, before the action runs. */
export type NamedYes = Exclude<OrderGate, { kind: "halt" }> | { kind: "pay"; site: string; label: string };

/** Why a personal agent's press is a payment before it is made: its name, or, for
 *  one its rules ask about anyway, what is known of the page. Else its two
 *  questions, the rules' and the money's, would be two cards. */
async function whyItPays(asker: MoneyAsker, pageUrl: string, pays: boolean, look: AgentLook): Promise<string | null> {
  if (pays) return "its name says so";
  return (await look()).page?.takesCard ? "the page takes card details" : paidBefore(asker.sessionId, pageUrl);
}

/** What a card calls the control of a call, or the words it is to be found by. */
export function calledFor(action: string, args: Record<string, unknown>, control: ControlFacts | null): string {
  const target = pressTargetOf(action, args);
  const words = target?.by === "text" ? target.text : target?.by === "selector" ? target.selector : target?.by === "instruction" ? target.instruction : "";
  return cardName(control?.name || words);
}

/** Ask for a press whose name says it pays, or say why it may not run. */
export async function askByName(action: string, pageUrl: string, asker: MoneyAsker, look: AgentLook, reads: PressReads = NO_READS, moneyPress?: string): Promise<NamedYes | { kind: "halt"; result: ToolResult }> {
  const { args, sessionId } = asker;
  // A key on such a page is asked about at the press, which sees what has the focus
  // (runWithPressesJudged): asked here as well, it would be two cards.
  if (moneyPress && pressesByKey(action, args)) return { kind: "none" };
  const beside = () => besideMoney(action, args, pageUrl, sessionId, look, reads);
  const order = await purchaseGate(action, args, pageUrl, sessionId, asker.onEvent, look, reads.find, reads.take, { stated: asker.stated, focus: reads.focus, also: async () => (await beside()).also });
  if (order.kind !== "none" || !boundAgentBrowser(sessionId)) return order;
  const { pays, first, also } = await beside();
  // On a bank's or a payment company's page every press is one about money.
  const label = pays ?? first ?? (moneyPress ? calledFor(action, args, await controlOfCall(action, args, withRecovered(args, look), reads)) : null);
  const why = label === null ? null : moneyPress ?? await whyItPays(asker, pageUrl, pays !== null, look);
  if (label === null || !why) return order;
  const site = siteNameOf(pageUrl);
  const yes = await bindYes(action, args, withRecovered(args, look), reads, true, { url: pageUrl, label });
  const which = amongAlike(await controlOfCall(action, args, withRecovered(args, look), reads));
  const no = await askAboutPress(asker, { key: JSON.stringify(["pay", pageOf(pageUrl), label, which]), button: label }, (stated) => questionFor(label, site, why, action, { stated, also }));
  if (no) return { kind: "halt", result: no };
  yes();
  return { kind: "pay", site, label };
}

/** A page's confirm box that is about paying, by the words the gates here know. */
const saysMoney = (message: string): boolean => sumsIn(message).length > 0 || namesPaying(message) || namesAnOrder({ label: message, ident: "" });

function questionFor(label: string, site: string, why: string, action: string, { stated, also }: Beside = NOTHING_BESIDE): MoneyQuestion {
  const press = label ? `Press ${quotedName(label)}` : "Press something the page gives no name";
  return {
    toolName: "browser.pay", asks: [{ kind: "money" }, ...(also?.asks ?? [])],
    ask: `${press} on ${site}. ${spaced(stated)}This can pay or move money: ${why}.${also ? ` ${also.says}` : ""}`,
    onlyIf: "Approve only if this is what you want done.",
    card: { action, site, button: shownName(label) || "(no name)" },
    waits: `${label ? `pressing ${quotedName(label)}` : "this press"} on ${site} can pay or move money (${why}), and that needs the user's own yes.`,
    ready: "Leave everything ready and tell them what is waiting; their Approve in the inbox presses it once.",
    declined: `The user did not approve pressing ${quotedName(label || "it")} on ${site}; it was not pressed.`,
  };
}

/** The question when the desktop app is too old to look at the press: about the
 *  app, not the page. */
function questionForOldApp(press: PaymentPress, site: string, called: string, action: string, { stated }: Beside): MoneyQuestion {
  const target = called ? quotedName(called) : "a control";
  const known = press.why ? ` This page also looks like a payment step: ${press.why}.${stated ? ` ${stated}` : ""}` : "";
  return {
    toolName: "browser.press", asks: [{ kind: "app-outdated" }, ...(press.why ? [{ kind: "money" } as const] : [])],
    ask: `Press ${target} on ${site}.${known} Until it is, LAX asks before every press, whatever the page. To stop this, quit LAX and open it again, or install its latest version.`,
    onlyIf: "Approve only if this is what you want done.",
    card: { action, site, button: shownName(called) || "(not known)" },
    waits: `the LAX app on this computer is older than LAX's server and can't check what a press does, so pressing ${target} on ${site} needs the user's own yes. Nothing is wrong with the page.`,
    ready: "Leave everything ready, tell them what is waiting, and that restarting or updating the LAX app stops these questions.",
    declined: `The user did not approve pressing ${target} on ${site}; it was not pressed.`,
  };
}

/** The question a press found at the page is asked with: an order button's own,
 *  which warns of a second order, or that it can pay. */
function questionAbout(press: PaymentPress, action: string, called: string, beside: Beside): MoneyQuestion {
  const site = siteNameOf(press.pageUrl);
  if (press.unchecked) return questionForOldApp(press, site, called, action, beside);
  return namesAnOrder(press) ? orderQuestion(site, press.label || press.ident, action, beside) : questionFor(press.label, site, press.why, action, beside);
}

/** Whether this press is of the control the card calls `label`: for a yes that is
 *  known by the card's words alone (single-press.ts `isApprovedToPay`). */
const isCalled = (press: Pick<PaymentPress, "controls">, label: string): boolean =>
  !!press.controls?.some((control) => control.name !== "" && [cardName(control.name), orderLabel(control)].some((name) => sameName(name, label)));

export interface JudgedPage {
  url: () => string;
  /** The yes askByName got. */
  named: NamedYes;
  /** The site of a financial page the owner already said yes to acting on, for
   *  this call. */
  yesOnSite: string | null;
  /** That yes was to the press as the page had it, and is no yes to another. */
  yesIsBound?: boolean;
  /** What the control is called, where the press itself can't be looked at. */
  called?: () => Promise<string>;
  /** What is known of the press this call made (browser/single-press.ts). */
  pressed?: () => CallPress;
  /** What a personal agent's rules ask about in a press found at the page. */
  look?: AgentLook;
}

/** Run the action with every press judged. */
export async function runWithPressesJudged(action: string, asker: MoneyAsker, page: JudgedPage, run: () => Promise<ToolResult>): Promise<ToolResult> {
  const { named } = page;
  const pressed = (): CallPress => page.pressed?.() ?? "none";
  const yesSite = named.kind === "none" ? siteNameOf(page.url()) : named.site;
  /** The press the owner said yes to at the page: from then on, that one alone. */
  let yes: PaymentPress | undefined;
  /** Whether the card shown before the action was about this press. */
  const onCard = (press: Pick<PaymentPress, "controls" | "pageUrl">): boolean =>
    yes === undefined && (isApprovedToPay(press.controls, press.pageUrl) ?? (named.kind !== "none" && isCalled(press, named.label)));
  // Whichever yes it was, it was to the payment the card showed.
  const otherPayment = (stated: string | undefined): boolean => asker.stated?.changed(stated) ?? false;
  /** A yes on a financial page is to the button it was given for. Where that was no
   *  control that could be named (page script), it is to this action there. */
  const coveredBySiteYes = (press: PaymentPress): boolean => !page.yesIsBound || (yes === undefined && (isApprovedToPay(press.controls, press.pageUrl) ?? true));
  /** The press they said yes to, with a clock in its name that went on. */
  const goesOn = (press: PaymentPress): boolean => yes?.place !== undefined && press.place === yes.place && isApprovedToPay(press.controls, press.pageUrl) === true;
  const cleared = (press: PaymentPress): boolean => !otherPayment(press.stated) && (press.key === yes?.key || goesOn(press)
    || (page.yesOnSite !== null && siteNameOf(press.pageUrl) === page.yesOnSite && coveredBySiteYes(press))
    || (siteNameOf(press.pageUrl) === yesSite && onCard(press)));
  const taken: NonNullable<Parameters<typeof withPressGuard>[0]["taken"]> = (press) => {
    const changed = whatChanged(press.controls, press.url);
    if (changed) return changed;
    if (otherPayment(press.stated)) return "the amount, who is paid or what for changed after your yes";
    // Which button a key presses was not known when the card was shown: an order
    // button that is not the one on it is not covered.
    const other = named.kind === "order" && yes === undefined && namesAnOrder(press) && !onCard({ controls: press.controls ?? undefined, pageUrl: press.url });
    return other ? `it is not the ${quotedName(named.label)} you said yes to` : null;
  };
  for (let cards = 0; cards < MOST_CARDS; cards++) {
    let out: Awaited<ReturnType<typeof withPressGuard<ToolResult>>>;
    try {
      out = await withPressGuard({ sessionId: asker.sessionId, pageUrl: page.url, cleared, taken, saysMoney, ...(asker.stated ? { withStated: asker.stated.script } : {}), unsettled: ({ stated, controls }) => mayBeClock(controls) || (asker.stated?.unsettled(stated) ?? false) }, run);
    } catch (e) {
      // However the call ended, an order button that was pressed is remembered.
      if (named.kind === "order" && yes === undefined) noteOrderClick({ content: "", isError: true }, named, pressed());
      throw e;
    }
    if (!out.stopped) return noteMade(out.value, out.made ?? yes, yes === undefined ? named : { kind: "none" }, named, pressed());
    const press = out.stopped;
    const called = press.unchecked ? await page.called?.().catch(() => "") ?? "" : "";
    const also = page.look && press.controls?.[0] ? (await besideMoney(action, asker.args, press.pageUrl, asker.sessionId, page.look, NO_READS, press.controls[0])).also : undefined;
    const no = await askAboutPress(asker, { key: press.key, button: press.label || called }, (stated) => questionAbout(press, action, called, { stated, also }));
    if (no) return no;
    yes = press;
    approvedAsNamed(press.controls?.[0], press.controls?.length === 0, true, { url: press.pageUrl });
  }
  return keptChanging();
}

/** The result of a press that was made: an order is remembered, and the agent is
 *  told what it may claim. `made`: as it was judged, or as the owner said yes to it. `byName`: the yes that covered it, when that was the one
 *  given before the action. A press nothing could look at is the one on the card. */
function noteMade(result: ToolResult, made: PaymentPress | undefined, byName: NamedYes, named: NamedYes, pressed: CallPress): ToolResult {
  if (byName.kind === "order") return noteOrderClick(result, byName, pressed);
  if (made && namesAnOrder(made)) return noteOrderClick(result, { kind: "order", site: siteNameOf(made.pageUrl), label: made.label || made.ident }, pressed);
  if (named.kind === "order" && made && !made.label && !made.ident) return noteOrderClick(result, named, pressed);
  return notePayment(result, made);
}

/** What the agent may claim after a payment press. */
function notePayment(result: ToolResult, made: PaymentPress | undefined): ToolResult {
  if (!made || result.isError || typeof result.content !== "string") return result;
  const note = `\n\nThe user approved this press as a payment step on ${siteNameOf(made.pageUrl)}. Say that something was paid or changed only if the page confirms it; if it does not, check before pressing it again.`;
  return { ...result, content: `${result.content}${note}` };
}

/** Test seam. */
export const _resetMoneyPressGateForTest = _resetWaitingPressesForTest;

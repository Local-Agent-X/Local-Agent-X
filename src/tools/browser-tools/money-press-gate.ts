/**
 * The one gate for a browser press that spends money, for every session and
 * both browsers.
 *
 * Before the action, by name: an order button (purchase-guard.ts), and for a
 * personal agent a control named as paying (agent-gates.ts). Names only ever
 * add a reason to ask.
 *
 * At the press, by facts: the action runs under browser/press-guard.ts, which
 * stops it when the element it is about to press is a payment step whatever
 * it is called. Then the owner is asked about that press, and on their yes
 * the action runs again with it cleared. If the page has changed meanwhile
 * and something else would be pressed, that is a new question.
 *
 * A yes covers one press: the order button already asked about is not asked
 * about twice, but only when what is pressed is an order button by its own
 * name; a yes to acting on a financial page (gates.ts) covers a press on that
 * site; a yes from the inbox covers the press the inbox item named.
 */
import type { ToolResult } from "../../types.js";
import { decisionRequiresPrompt, getRiskDecision, workOfArgs } from "../../approval-decision.js";
import { boundAgentBrowser } from "../../session/agent-binding.js";
import { userGrantOf, withoutInternalArgs } from "../../tool-execution/internal-args.js";
import { withPressGuard, type PaymentPress } from "../../browser/press-guard.js";
import { shownName, quotedName } from "../../tool-execution/card-words.js";
import { blocked } from "../result-helpers.js";
import { commitControlOf, namesPaying } from "./agent-gates.js";
import { askForMoney, siteNameOf, type MoneyAsker, type MoneyQuestion } from "./money-ask.js";
import { namesAnOrder, noteOrderClick, orderQuestion, purchaseGate, type OrderGate } from "./purchase-guard.js";

type Look = Parameters<typeof purchaseGate>[5];
/** The owner's yes given by name, before the action runs. */
export type NamedYes = Exclude<OrderGate, { kind: "halt" }> | { kind: "pay"; site: string; label: string };

/** Ask for a press whose name says it pays, or say why it may not run. */
export async function askByName(action: string, pageUrl: string, asker: MoneyAsker, look: Look): Promise<NamedYes | { kind: "halt"; result: ToolResult }> {
  const order = await purchaseGate(action, asker.args, pageUrl, asker.sessionId, asker.onEvent, look);
  if (order.kind !== "none" || !boundAgentBrowser(asker.sessionId)) return order;
  const commit = await commitControlOf(action, asker.args, look);
  if (commit?.kind.risk !== "money" || !decisionRequiresPrompt(getRiskDecision("money", asker.sessionId, workOfArgs(asker.args)))) return order;
  const site = siteNameOf(pageUrl);
  const question = questionFor(commit.label, site, "its name says so", action);
  const no = userGrantOf(asker.args, question.asks) === undefined ? await askForMoney(asker, question) : null;
  if (no) return { kind: "halt", result: no };
  return { kind: "pay", site, label: commit.label };
}

/** A sum of money: a number beside a currency's sign or its code. */
const CODES = Intl.supportedValuesOf("currency").join("|");
const SUM = new RegExp(String.raw`\p{Sc} ?\d|\d ?\p{Sc}|\b(?:${CODES}) ?\d|\d ?(?:${CODES})\b`, "u");
/** A page's confirm box that is about paying, by the words the gates here know. */
const saysMoney = (message: string): boolean => SUM.test(message) || namesPaying(message) || namesAnOrder({ label: message, ident: "" });

function questionFor(label: string, site: string, why: string, action: string): MoneyQuestion {
  const press = label ? `Press ${quotedName(label)}` : "Press something the page gives no name";
  return {
    toolName: "browser.pay", asks: [{ kind: "money" }],
    ask: `${press} on ${site}. This can pay or move money: ${why}.`,
    onlyIf: "Approve only if this is what you want done.",
    card: { action, site, button: shownName(label) || "(no name)" },
    waits: `${label ? `pressing ${quotedName(label)}` : "this press"} on ${site} can pay or move money (${why}), and that needs the user's own yes.`,
    ready: "Leave everything ready and tell them what is waiting; their Approve in the inbox presses it once.",
    declined: `The user did not approve pressing ${quotedName(label || "it")} on ${site}; it was not pressed.`,
  };
}

/** The question when the desktop app is too old to look at the press: about the
 *  app, not the page. */
function questionForOldApp(press: PaymentPress, site: string, called: string, action: string): MoneyQuestion {
  const target = called ? quotedName(called) : "a control";
  const known = press.why ? ` This page also looks like a payment step: ${press.why}.` : "";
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
function questionAbout(press: PaymentPress, action: string, called: string): MoneyQuestion {
  const site = siteNameOf(press.pageUrl);
  if (press.unchecked) return questionForOldApp(press, site, called, action);
  return namesAnOrder(press) ? orderQuestion(site, press.label || press.ident, action) : questionFor(press.label, site, press.why, action);
}

/** Presses waiting in the inbox: the call, and the press its item named. A
 *  yes given after a restart finds none here and is asked again. */
const waiting = new Map<string, string>();
const MOST_WAITING = 500;

function callKey({ args, sessionId }: MoneyAsker): string {
  const given = Object.entries(withoutInternalArgs(args)).sort(([a], [b]) => (a < b ? -1 : 1));
  return JSON.stringify([sessionId, given]);
}

function rememberWaiting(call: string, press: PaymentPress): void {
  waiting.delete(call);
  waiting.set(call, press.key);
  if (waiting.size > MOST_WAITING) waiting.delete(waiting.keys().next().value!);
}

/** A page that offers a different press each time it is asked about is not
 *  chased past this many cards. */
const MOST_CARDS = 3;

/**
 * Run the action with every press judged. `named` is the yes askByName got;
 * `yesOnSite` the site of a financial page the owner already said yes to
 * acting on, for this call.
 */
export async function runWithPressesJudged(
  action: string,
  asker: MoneyAsker,
  page: { url: () => string; named: NamedYes; yesOnSite: string | null; called?: () => Promise<string> },
  run: () => Promise<ToolResult>,
): Promise<ToolResult> {
  let { named } = page;
  const call = callKey(asker);
  // The yes to a press the inbox named is to that press, and to nothing the
  // call would press instead by now.
  const fromInbox = userGrantOf(asker.args, []) !== undefined ? waiting.get(call) : undefined;
  if (fromInbox !== undefined) waiting.delete(call);
  let yes: string | undefined;
  const clearedByName = (press: PaymentPress): boolean =>
    (named.kind === "order" && siteNameOf(press.pageUrl) === named.site && namesAnOrder(press))
    || (named.kind === "pay" && siteNameOf(press.pageUrl) === named.site && (press.label === named.label || press.names.includes(named.label)));
  const cleared = (press: PaymentPress): boolean => {
    if (press.key === yes) return true;
    if (fromInbox !== undefined) return press.key === fromInbox && userGrantOf(asker.args, questionAbout(press, action, "").asks) !== undefined;
    return (page.yesOnSite !== null && siteNameOf(press.pageUrl) === page.yesOnSite) || clearedByName(press);
  };
  for (let cards = 0; cards < MOST_CARDS; cards++) {
    const out = await withPressGuard({ sessionId: asker.sessionId, pageUrl: page.url, cleared, saysMoney }, run);
    if (!out.stopped) {
      if (named.kind === "none" && out.made && namesAnOrder(out.made)) named = { kind: "order", site: siteNameOf(out.made.pageUrl), label: out.made.label || out.made.ident };
      return named.kind === "order" ? noteOrderClick(out.value, named) : notePayment(out.value, out.made);
    }
    const no = await askForMoney(asker, questionAbout(out.stopped, action, out.stopped.unchecked ? await page.called?.().catch(() => "") ?? "" : ""));
    if (no) {
      if (no.metadata?.needsUser) rememberWaiting(call, out.stopped);
      return no;
    }
    yes = out.stopped.key;
  }
  return blocked("BLOCKED: the page kept changing what would be pressed while the user was being asked, so nothing was pressed.", {
    layer: "browser-purchase", browserStatus: "page-changed", recovery: "Look at the page again and press the control you mean by its ref.",
  });
}

/** What the agent may claim after a payment press. */
function notePayment(result: ToolResult, made: PaymentPress | undefined): ToolResult {
  if (!made || result.isError || typeof result.content !== "string") return result;
  const note = `\n\nThe user approved this press as a payment step on ${siteNameOf(made.pageUrl)}. Say that something was paid or changed only if the page confirms it; if it does not, check before pressing it again.`;
  return { ...result, content: `${result.content}${note}` };
}

/** Test seam. */
export function _resetMoneyPressGateForTest(): void { waiting.clear(); }

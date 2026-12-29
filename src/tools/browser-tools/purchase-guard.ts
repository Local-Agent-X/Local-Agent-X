/**
 * The order button: the one browser click that spends the user's money.
 *
 * A chat that asked to "reorder the Purell" told the agent what to buy, not
 * that any click on any "Place your order" button, any number of times, is
 * fine. So, whatever the autonomy profile says:
 *
 *   1. one yes per order click: the click waits on an approval card naming the
 *      site and the button (alwaysAsk, so no earlier yes covers it); an
 *      unattended run parks it in the inbox instead;
 *   2. a repeat is named: if an order was placed on the same site in the last
 *      REPEAT_WINDOW_MS (from any chat), the card says this would be a second
 *      order and the agent is told to look at the order history first;
 *   3. no claim without proof: the click's result tells the agent it may say
 *      the order went through only if the page shows a confirmation.
 *
 * The agent clicks the button by ref, by its text, by a selector, by `act`, or
 * from page script, or presses Enter or Space on it (`press`); what a call
 * presses is press-target.ts. Which element has focus is not read: on a page with an order button,
 * either key is taken as pressing it. A miss errs toward asking: a false
 * positive costs one extra tap on a card, a false negative a second order.
 *
 * Those names are English. On a page that takes card payment, a button whose
 * name the app cannot read (unread-button.ts) waits on a card too: one that
 * says so, records no order and never speaks of a second one.
 */
import type { ServerEvent, ToolResult } from "../../types.js";
import type { BrowserObservation, DurableRef } from "../../browser/observation-types.js";
import { approvedAsNamed, type CallPress } from "../../browser/single-press.js";
import { cardName, visibleName } from "./card-name.js";
import { isPressed, pressTargetOf } from "./press-target.js";
import { unreadButtonOf, type PageLook, type SelectorLook, type UnreadPress } from "./unread-button.js";
import { getApprovalManager } from "../../approval-manager.js";
import { blocked, declined, needsUser } from "../result-helpers.js";
import { toolCallIdOf, unattendedCall, userGrantOf } from "../../tool-execution/internal-args.js";

/** A control that places an order, by its own name. */
const ORDER_CONTROL =
  /^(?:place (?:your |my |the )?order(?: and pay)?|buy now|buy it now|complete (?:my |your |the )?(?:purchase|order|checkout)|submit (?:my |your |the )?order|confirm (?:and pay|purchase|order|payment)|pay now|pay \$?[\d.,]+(?: now)?|place order now)$/i;
/** The same, inside a sentence: `act`'s instruction, a click_text. */
const ORDER_PHRASE =
  /\b(?:place (?:your |my |the )?order|buy (?:it )?now|complete (?:my |your |the )?(?:purchase|checkout)|submit (?:my |your |the )?order|pay now|confirm (?:and pay|purchase|order))\b/i;
/** The same as code spells it: an element id or name ("placeYourOrder1"), a
 *  CSS selector, page script. */
const ORDER_IDENT = /place[ _-]?(?:your[ _-]?)?order|buy[ _-]?now|submit[ _-]?order|complete[ _-]?purchase|pay[ _-]?now/i;

export const REPEAT_WINDOW_MS = 2 * 60 * 60_000;

/** When an order button was last pressed on a site, and whether the press is
 *  known to have reached the page. */
const placed = new Map<string, { at: number; sure: boolean }>();
let now: () => number = Date.now;

function siteOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, "") || "this site"; } catch { return "this site"; }
}

/** The order button this call would press, by its label; null when it presses
 *  none. `look` is the page's observation, read only for a click by ref. */
export async function orderButtonOf(
  action: string,
  args: Record<string, unknown>,
  look: () => Promise<Pick<BrowserObservation, "currentRefs">>,
): Promise<string | null> {
  const target = pressTargetOf(action, args);
  if (!target) return null;
  const isOrder = (ref: DurableRef) => ORDER_CONTROL.test(visibleName(ref.name)) || ORDER_IDENT.test(ref.ids?.id ?? "") || ORDER_IDENT.test(ref.ids?.name ?? "");
  const labelOf = (ref: DurableRef | undefined) => (ref ? visibleName(ref.name) || "the order button" : null);
  switch (target.by) {
    case "ref": {
      const ref = (await look()).currentRefs.find((r) => r.id === target.ref);
      return labelOf(ref && isOrder(ref) && (!target.controlOnly || isPressed(ref)) ? ref : undefined);
    }
    case "selector": return ORDER_IDENT.test(target.selector) ? target.selector : null;
    case "text": return ORDER_CONTROL.test(target.text) || ORDER_PHRASE.test(target.text) ? target.text : null;
    case "instruction": return ORDER_PHRASE.test(target.instruction) ? target.instruction : null;
    case "script": return ORDER_IDENT.test(target.script) || ORDER_PHRASE.test(target.script) ? "an order button, from page script" : null;
    case "focus": return labelOf((await look()).currentRefs.find(isOrder));
  }
}

/** When an order was last placed on `site` within the repeat window. */
function recentOrder(site: string): { at: number; sure: boolean } | null {
  const order = placed.get(site);
  return order !== undefined && now() - order.at < REPEAT_WINDOW_MS ? order : null;
}

function minutesAgo(at: number): string {
  const m = Math.max(1, Math.round((now() - at) / 60_000));
  return m === 1 ? "a minute ago" : `${m} minutes ago`;
}

export type OrderGate =
  | { kind: "none" }
  | { kind: "halt"; result: ToolResult }
  | { kind: "order"; site: string; label: string }
  /** The user let an unreadable button be pressed: no order is known of. */
  | { kind: "unread"; site: string; label: string };

/** What the card, its refusals and the inbox say about one press. */
interface PressAsk { toolName: string; ask: string; blocked: string; recovery: string; confirm?: string; declined: string }

function orderAsk(site: string, label: string): PressAsk {
  const prior = recentOrder(site);
  const repeat = prior === null ? ""
    : prior.sure ? ` An order was already placed on ${site} ${minutesAgo(prior.at)}: approving this places a SECOND order.`
    : ` An order button was already pressed on ${site} ${minutesAgo(prior.at)}, and whether that order went through is not known: approving this may place a SECOND order. Check the order history first.`;
  return {
    toolName: "browser.place_order",
    ask: `Place an order on ${site}: press "${label}". This spends money and may not be undoable.${repeat}`,
    blocked: `pressing "${label}" places an order on ${site}, and each order needs the user's own yes.`,
    recovery: "This run cannot ask the user. Tell them the order is ready to place; their Approve in the inbox presses the button once.",
    confirm: "Approve only if this is the order you asked for.",
    declined: `The user did not approve placing the order on ${site}; "${label}" was not pressed.`,
  };
}

/** The page's own name for the button comes last: nothing follows it that it
 *  could pretend to be. */
function unreadAsk(site: string, press: UnreadPress, label: string): PressAsk {
  const page = press.takesCard ? "this page takes card payment" : "the app could not check whether this page takes card payment";
  const what = {
    button: { does: `Press a button on ${site}`, name: `The page names the button "${label}"` },
    key: { does: `Press a key on ${site} that may press a button`, name: `The page names the button "${label}"` },
    selector: { does: `Press a button on ${site}`, name: `The agent finds the button by "${label}"` },
  }[press.how];
  const ask = `${what.does}. The app cannot read what this button does, and ${page}. It may spend money: approve only if you know what it does and want it pressed.`;
  return {
    toolName: "browser.press_unread_button",
    ask: `${ask} ${what.name}`,
    blocked: `the app cannot read what this button on ${site} does, and ${page}, so pressing it needs the user's own yes. ${what.name}`,
    recovery: "This run cannot ask the user. Tell them which button is waiting and what you believe it does; their Approve in the inbox presses it once.",
    declined: `The user did not approve pressing "${label}" on ${site}; it was not pressed.`,
  };
}

/** Ask for this order click, or for a button the app cannot read on a page
 *  that takes card payment; or say why it may not run. */
export async function purchaseGate(
  action: string,
  args: Record<string, unknown>,
  pageUrl: string,
  sessionId: string,
  onEvent: ((e: { type: string; [k: string]: unknown }) => void) | undefined,
  look: PageLook,
  find?: SelectorLook,
): Promise<OrderGate> {
  const order = await orderButtonOf(action, args, look);
  const unread = order ? null : await unreadButtonOf(action, args, look, find);
  if (!order && !unread) return { kind: "none" };
  const label = cardName(order ?? unread?.label ?? "") || "a button with no visible name";
  const site = siteOf(pageUrl);
  const approved: OrderGate = { kind: unread ? "unread" : "order", site, label };
  if (userGrantOf(args) !== undefined) { approvedAsNamed(); return approved; }
  const says = unread ? unreadAsk(site, unread, label) : orderAsk(site, label);
  if (!onEvent || unattendedCall(args)) {
    return { kind: "halt", result: needsUser(blocked(
      `BLOCKED: ${says.blocked}`,
      { layer: "browser-purchase", browserStatus: "approval-required", recovery: says.recovery },
    ), says.ask) };
  }
  const outcome = await getApprovalManager().requestApprovalDetailed({
    toolName: says.toolName,
    toolCallId: toolCallIdOf(args) ?? `browser-order-${sessionId}`,
    sessionId,
    context: says.confirm ? `${says.ask} ${says.confirm}` : says.ask,
    args: { action, site, button: label },
    alwaysAsk: true,
    // Money: Agent in Command still asks (Peter, 2026-12-06).
    consent: "money",
    emit: onEvent as (event: ServerEvent) => void,
  });
  if (outcome.approved) { approvedAsNamed(); return approved; }
  return { kind: "halt", result: declined(
    `${says.declined} Do not press it another way. Ask them what they want.`,
    { layer: "browser-purchase", browserStatus: "declined" },
  ) };
}

/** After an approved order click: remember it, and tell the agent what it may
 *  claim. A failed click places nothing and is not remembered. `press` is what
 *  the browser knows of the press (browser/single-press.ts): one that was sent
 *  is remembered however the call ended, and one that may not have reached the
 *  page is remembered as that. */
export function noteOrderClick(result: ToolResult, gate: OrderGate, press: CallPress = "none"): ToolResult {
  if (gate.kind !== "order" || (result.isError && press === "none")) return result;
  placed.set(gate.site, { at: now(), sure: press !== "unsure" });
  const note =
    `\n\n${press === "unsure" ? "ORDER BUTTON MAY HAVE BEEN PRESSED" : "ORDER BUTTON PRESSED"} ("${gate.label}" on ${gate.site}). Tell the user the order went through only if this page shows a confirmation ` +
    "(an order number, or words like \"Order placed\" / \"Thank you, your order\"). If it does not, say you can't confirm it yet and check the site's " +
    "order history before anything else. Never press it again for this request: a second press can place a second order.";
  return typeof result.content === "string" ? { ...result, content: `${result.content}${note}` } : result;
}

/** Test seams. */
export function _resetPurchaseGuardForTest(clock: (() => number) | null = null): void { placed.clear(); now = clock ?? Date.now; }

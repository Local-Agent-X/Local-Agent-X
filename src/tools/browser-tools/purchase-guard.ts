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
 * presses is press-target.ts. Its words are judged, and so is the control the
 * press will take, found as the press finds it (pressed-control.ts). Which element
 * has focus is not read here: on a page with an order button, either key is taken
 * as pressing it. A miss errs toward asking: a false
 * positive costs one extra tap on a card, a false negative a second order.
 *
 * Those names are English. On a page that takes card payment, a button whose
 * name the app cannot read (unread-button.ts) waits on a card too: one that
 * says so, records no order and never speaks of a second one. On the owner's own
 * app on this machine the language is no reason by itself: there it asks only when
 * the page is known to take a card.
 *
 * The yes is to the button on the card. What the press lands on is held against it
 * at the press (browser/single-press.ts `whatChanged`), and another order button
 * is a new question (money-press-gate.ts).
 *
 * How the agent named the control changes nothing: by its number, its words, an
 * instruction, any selector or a key, the same control asks the same.
 */
import type { ToolResult } from "../../types.js";
import type { ControlFacts } from "../../browser/control-facts.js";
import type { BrowserObservation } from "../../browser/observation-types.js";
import type { PageFacts } from "../../browser/page-facts.js";
import { isOwnApp } from "../../browser/payment-page.js";
import { amongAlike, pageOf, type CallPress } from "../../browser/single-press.js";
import { cardName, visibleName } from "./card-name.js";
import { askAboutPress, NOTHING_BESIDE, siteNameOf, spaced, type Beside, type MoneyAsker, type MoneyQuestion } from "./money-ask.js";
import { isButton, isPressed, pressTargetOf } from "./press-target.js";
import { bindYes, bothEnds, controlOfCall, facesOf, lastWords, pressesByKey, NO_READS, pressedControl, type FocusLook, type PressReads, type TextLook } from "./pressed-control.js";
import { cannotRead, langsOf, unreadButtonOf, type PageLook, type SelectorLook, type UnreadPress } from "./unread-button.js";
import { quotedName, shownName } from "../../tool-execution/card-words.js";
import type { AskRecord } from "../../tool-execution/owner-yes.js";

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

/** What says so inside a longer name ("Buy now: 12 months") says it on a button;
 *  in a link it may be a headline. With words the app cannot read it is not known
 *  whole, and has a card that says so (unread-button.ts). */
const saysOrder = (control: ControlFacts): boolean =>
  ORDER_CONTROL.test(visibleName(control.name)) || (isButton(control) && !cannotRead(control.name, []) && ORDER_PHRASE.test(visibleName(control.name))) || ORDER_IDENT.test(control.ids?.id ?? "") || ORDER_IDENT.test(control.ids?.name ?? "") || lastWords(control, ORDER_CONTROL);
const isOrder = (control: ControlFacts): boolean => facesOf(control).some(saysOrder);
function labelOf(given: ControlFacts | undefined): string | null {
  if (!given) return null;
  const control = facesOf(given).find(saysOrder) ?? given;
  return (lastWords(control, ORDER_CONTROL) ? bothEnds(control.wholeName!) : visibleName(control.name)) || "the order button";
}

/** What the card calls a control that may be an order button. */
export const orderLabel = (control: ControlFacts): string => cardName(labelOf(control) ?? "");

/** The element pressed is an order button by its own label, id or name. */
export function namesAnOrder(control: { label: string; ident: string }): boolean {
  return ORDER_CONTROL.test(visibleName(control.label)) || ORDER_PHRASE.test(control.label) || ORDER_IDENT.test(control.ident);
}

/** Whether this gate asks before `control` is pressed by this call: for one that
 *  came after the gate looked (browser/single-press.ts `whatChanged`). */
export function orderAsksFor(action: string, args: Record<string, unknown>, control: ControlFacts, page: PageFacts | undefined, pageUrl = ""): boolean {
  const target = pressTargetOf(action, args);
  if (!target && !pressesByKey(action, args)) return false;
  if (target?.by === "ref" && target.controlOnly && !isPressed(control)) return false;
  const unreadAsks = page ? page.takesCard : !isOwnApp(pageUrl);
  return isOrder(control) || (unreadAsks && isPressed(control) && cannotRead(control.name, langsOf(control, page)));
}

/** The order button this call would press, by its label; null when it presses
 *  none. `look` is the page's observation, read only when the words of the call
 *  do not name one. */
export async function orderButtonOf(
  action: string,
  args: Record<string, unknown>,
  look: () => Promise<Pick<BrowserObservation, "currentRefs" | "page">>,
  reads: PressReads = NO_READS,
): Promise<string | null> {
  const pressed = pressTargetOf(action, args), target = pressed ?? (pressesByKey(action, args) ? { by: "focus" } as const : null);
  if (!target) return null;
  const taken = async () => {
    const control = await pressedControl(target, look, reads);
    return labelOf(control && isOrder(control) ? control : undefined);
  };
  switch (target.by) {
    case "ref": {
      const ref = (await look()).currentRefs.find((r) => r.id === target.ref);
      return labelOf(ref && isOrder(ref) && (!target.controlOnly || isPressed(ref)) ? ref : undefined);
    }
    case "selector": {
      // The control it finds says what it is, as by every other way. The selector's
      // own wording only adds a question, and is all there is where the page can't
      // say: what comes later is judged at the press (`orderAsksFor`).
      const control = await pressedControl(target, look, reads);
      if (control && isOrder(control)) return labelOf(control);
      return ORDER_IDENT.test(target.selector) ? control?.name || target.selector : null;
    }
    case "text": return ORDER_CONTROL.test(target.text) || ORDER_PHRASE.test(target.text) ? target.text : taken();
    case "instruction": return ORDER_PHRASE.test(target.instruction) ? target.instruction : taken();
    case "script": return ORDER_IDENT.test(target.script) || ORDER_PHRASE.test(target.script) ? "an order button, from page script" : null;
    case "focus": {
      // The control that has the focus, or its form's button; else any of the list may be it.
      const focused = await reads.focus?.();
      if (focused && isPressed(focused)) return labelOf(isOrder(focused) ? focused : undefined);
      return pressed && labelOf((await look()).currentRefs.find(isOrder));
    }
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

/** What an order is asked with: that it spends money, and that it may be a
 *  second one. A yes given before an order went in was not to a second. */
export function orderQuestion(site: string, label: string, action: string, { stated, also }: Beside = NOTHING_BESIDE): MoneyQuestion {
  const prior = recentOrder(site);
  const asks: AskRecord[] = [{ kind: "money" }, ...(prior === null ? [] : [{ kind: "repeat-order" } as const]), ...(also?.asks ?? [])];
  const repeat = prior === null ? ""
    : prior.sure ? ` An order was already placed on ${site} ${minutesAgo(prior.at)}: approving this places a SECOND order.`
    : ` An order button was already pressed on ${site} ${minutesAgo(prior.at)}, and whether that order went through is not known: approving this may place a SECOND order. Check the order history first.`;
  return {
    toolName: "browser.place_order", asks,
    ask: `Place an order on ${site}: press ${quotedName(label)}. ${spaced(stated)}This spends money and may not be undoable.${also ? ` ${also.says}` : ""}${repeat}`,
    card: { action, site, button: shownName(label) },
    onlyIf: "Approve only if this is the order you asked for.",
    waits: `pressing ${quotedName(label)} places an order on ${site}, and each order needs the user's own yes.`,
    ready: "Tell them the order is ready to place; their Approve in the inbox presses the button once.",
    declined: `The user did not approve placing the order on ${site}; ${quotedName(label)} was not pressed.`,
  };
}

/** The page's own name for the button comes last: nothing follows it that it
 *  could pretend to be. */
function unreadQuestion(site: string, press: UnreadPress, label: string, action: string, { stated, also }: Beside): MoneyQuestion {
  const page = press.takesCard ? "this page takes card payment" : "the app could not check whether this page takes card payment";
  const what = {
    button: { does: `Press a button on ${site}`, name: `The page names the button ${quotedName(label)}` },
    key: { does: `Press a key on ${site} that may press a button`, name: `The page names the button ${quotedName(label)}` },
    selector: { does: `Press a button on ${site}`, name: `The agent finds the button by ${quotedName(label)}` },
  }[press.how];
  return {
    toolName: "browser.press_unread_button", asks: [{ kind: "money" }, ...(also?.asks ?? [])],
    ask: `${what.does}. The app cannot read what this button does, and ${page}. ${spaced(stated)}${spaced(also?.says ?? "")}It may spend money: approve only if you know what it does and want it pressed. ${what.name}`,
    card: { action, site, button: label },
    waits: `the app cannot read what this button on ${site} does, and ${page}, so pressing it needs the user's own yes. ${what.name}`,
    ready: "Tell them which button is waiting and what you believe it does; their Approve in the inbox presses it once.",
    declined: `The user did not approve pressing ${quotedName(label)} on ${site}; it was not pressed.`,
  };
}

/** Ask for this order click, or for a button the app cannot read on a page
 *  that takes card payment; or say why it may not run. */
export async function purchaseGate(
  action: string,
  args: Record<string, unknown>,
  pageUrl: string,
  sessionId: string,
  onEvent: MoneyAsker["onEvent"],
  look: PageLook,
  find: SelectorLook = NO_READS.find,
  take: TextLook = NO_READS.take,
  { stated, also, focus }: { stated?: MoneyAsker["stated"]; also?: () => Promise<Beside["also"]>; focus?: FocusLook } = {},
): Promise<OrderGate> {
  const reads: PressReads = { find, take, ...(focus ? { focus } : {}) };
  const order = await orderButtonOf(action, args, look, reads);
  const found = order ? null : await unreadButtonOf(action, args, look, find, focus);
  const unread = found && !found.takesCard && isOwnApp(pageUrl) ? null : found;
  if (!order && !unread) return { kind: "none" };
  const label = cardName(order ?? unread?.label ?? "") || "a button with no visible name";
  const site = siteNameOf(pageUrl);
  const kind = unread ? "unread" : "order";
  // The yes is for this control: read before it is asked for, bound when it is given.
  const yes = await bindYes(action, args, look, reads, true, { url: pageUrl, label });
  const which = amongAlike(await controlOfCall(action, args, look, { find, take }));
  const beside = await also?.();
  const no = await askAboutPress({ args, sessionId, onEvent, ...(stated ? { stated } : {}) }, { key: JSON.stringify([kind, pageOf(pageUrl), label, which]), button: label }, (says) => (
    unread ? unreadQuestion(site, unread, label, action, { stated: says, also: beside }) : orderQuestion(site, label, action, { stated: says, also: beside })));
  if (no) return { kind: "halt", result: no };
  yes();
  return { kind, site, label };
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

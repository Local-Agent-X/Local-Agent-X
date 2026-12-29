/**
 * What a personal agent's money card says of the payment itself: the amount, who
 * is paid and what for, in the page's own words (browser/payment-stated.ts). Where
 * the page states one of them in no way the app can read, the card says that: the
 * owner is never shown a guess, and never left to notice that something is missing
 * (the owner, 2026-12-28).
 */
import type { BrowserBackend } from "../../browser/backend.js";
import { readPaymentStated, sumsIn, type PaymentStated, type Stated } from "../../browser/payment-stated.js";
import { quotedName } from "../../tool-execution/card-words.js";
import { siteNameOf } from "./money-ask.js";

const UNREAD = "Amount, who is paid and what for: the page could not be read for them.";
const NOT_SAID = "the page does not say in a way the app can read";

const each = (stated: readonly Stated[]): string => stated.map(({ called, says }) => `${quotedName(says)} (${quotedName(called)})`).join(", ");
function one(stated: readonly Stated[], none: string): string {
  if (stated.length === 0) return none;
  return stated.length === 1 ? quotedName(stated[0].says) : `the page names more than one: ${each(stated)}`;
}

/** The three, as sentences. `button`: what the control pressed is called, whose
 *  own sum is the first word on the amount. */
export function paymentSentences(stated: PaymentStated | null, button: string, pageUrl: string): string {
  const onButton = sumsIn(button).map((says) => ({ called: "on the button", says }));
  if (!stated && onButton.length === 0) return UNREAD;
  const amounts = [...onButton, ...(stated?.amounts ?? []).filter(({ says }) => !onButton.some((sum) => sum.says === says))];
  const title = stated?.title ? `; its title is ${quotedName(stated.title)}` : "";
  return `Amount: ${one(amounts, NOT_SAID)}. Paid to: ${one(stated?.payees ?? [], `${NOT_SAID}; it is on ${siteNameOf(pageUrl)}`)}. For: ${one(stated?.purposes ?? [], `${NOT_SAID}${title}`)}.`;
}

/** Reads the page now and says the three. */
export const statedPayment = async (manager: Pick<BrowserBackend, "evaluate" | "getCurrentUrl">, button: string): Promise<string> =>
  paymentSentences(await readPaymentStated(manager), button, manager.getCurrentUrl());

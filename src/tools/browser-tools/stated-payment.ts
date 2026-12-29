/**
 * What a personal agent's money card says of the payment itself: the amount, who
 * is paid and what for, in the page's own words (browser/payment-stated.ts). Where
 * the page states one of them in no way the app can read, the card says that: the
 * owner is never shown a guess, and never left to notice that something is missing
 * (the owner, 2026-12-28).
 */
import type { BrowserBackend } from "../../browser/backend.js";
import { asPaymentStated, paymentStatedScript, readPaymentStated, SHOWN_OF_EACH, sumsIn, type PaymentStated, type Stated } from "../../browser/payment-stated.js";
import { UNSETTLED_LOOKS, UNSETTLED_MS } from "../../browser/press-guard.js";
import { quotedName } from "../../tool-execution/card-words.js";
import { siteNameOf, type StatedPayment } from "./money-ask.js";

const UNREAD = "Amount, who is paid and what for: the page could not be read for them.";
const NOT_SAID = "the page does not say in a way the app can read";

/** As much of the page's words as a card shows. */
const SHOWN_CHARS = 80;
const shown = (says: string): string => quotedName(says.length > SHOWN_CHARS ? `${says.slice(0, SHOWN_CHARS - 1)}…` : says);

const each = (stated: readonly Stated[]): string => stated.map(({ called, says }) => `${shown(says)} (${shown(called)})`).join(", ");
function one(stated: readonly Stated[], none: string): string {
  if (stated.length === 0) return none;
  return stated.length === 1 ? shown(stated[0].says)
    : `the page names more than one: ${each(stated.slice(0, SHOWN_OF_EACH))}${stated.length > SHOWN_OF_EACH ? `, and ${stated.length - SHOWN_OF_EACH} more that are not shown here` : ""}`;
}

/** The three, as sentences. `button`: what the control pressed is called, whose
 *  own sum is the first word on the amount. */
export function paymentSentences(stated: PaymentStated | null, button: string, pageUrl: string): string {
  const onButton = sumsIn(button).map((says) => ({ called: "on the button", says }));
  if (!stated && onButton.length === 0) return UNREAD;
  const amounts = [...onButton, ...(stated?.amounts ?? []).filter(({ says }) => !onButton.some((sum) => sum.says === says))];
  const title = stated?.title ? `; its title is ${shown(stated.title)}` : "";
  const near = [...new Set(stated?.near ?? [])];
  return `Amount: ${one(amounts, `${NOT_SAID}${near.length > 0 ? `; near the button it shows ${near.slice(0, SHOWN_OF_EACH).map(shown).join(" and ")}` : ""}`)}. Paid to: ${one(stated?.payees ?? [], `${NOT_SAID}; it is on ${siteNameOf(pageUrl)}`)}. For: ${one(stated?.purposes ?? [], `${NOT_SAID}${title}`)}.`;
}

const namesAmount = (stated: PaymentStated, button: string): boolean => stated.amounts.length > 0 || sumsIn(button).length > 0;

/** The amount (or, where none is named, a sum near the button), the payee and the purpose alone: a title that blinks is no other
 *  payment. */
const exactly = (stated: PaymentStated | null, button: string): string =>
  JSON.stringify([sumsIn(button), stated && [stated.amounts, stated.payees, stated.purposes].map((list) => list.map(({ called, says }) => [called, says])), stated && !namesAmount(stated, button) ? stated.near ?? [] : []]);

/** Whether the page names fewer amounts than it did. */
const fewer = (stated: PaymentStated | null, before = 0): boolean => (stated?.amounts.length ?? 0) < before;

/** One call's reading of what the page says of a payment. `onCard`: false for a chat
 *  whose cards leave that to the page; a yes is still to that payment alone. */
export function statedPayment(manager: Pick<BrowserBackend, "evaluate" | "getCurrentUrl">, onCard = true): StatedPayment {
  let agreed: { button: string; exactly: string; amounts: number } | undefined;
  return {
    async read(button, before) {
      let stated = await readPaymentStated(manager, onCard ? button : "");
      for (let looks = 1; looks <= UNSETTLED_LOOKS && fewer(stated, before?.amounts); looks++) {
        await new Promise((resolve) => setTimeout(resolve, UNSETTLED_MS));
        stated = await readPaymentStated(manager, onCard ? button : "");
      }
      return { says: onCard ? paymentSentences(stated, button, manager.getCurrentUrl()) : "", exactly: exactly(stated, button), amounts: stated?.amounts.length ?? 0 };
    },
    agree(button, stated) { agreed = { button, exactly: stated.exactly, amounts: stated.amounts ?? 0 }; },
    script: () => paymentStatedScript(onCard ? agreed?.button : ""),
    unsettled: (raw) => raw !== undefined && fewer(asPaymentStated(raw), agreed?.amounts),
    changed: (raw) => agreed !== undefined && raw !== undefined && exactly(asPaymentStated(raw), agreed.button) !== agreed.exactly,
  };
}

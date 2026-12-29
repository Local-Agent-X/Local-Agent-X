/**
 * Which of a payment company's frames holds a card form, and which only a
 * button, a "4 payments of $20" line, a row of logos or nothing at all. The
 * second kind sits on ordinary product pages, so having one on screen does not
 * make every press there a payment; a press on the frame itself still is one.
 *
 * Told apart by the address the frame is at, from each company's own scripts
 * and manuals. An address not known here counts as a card form.
 */
import { moneyHostOfUrl } from "../net/payment-companies.js";

export interface PageFrame {
  src: string;
  /** The company's own message element around the frame: its tag and classes. */
  holder: string[];
}

/** Company → the frames that hold no card form, by host and path. */
const NO_CARD_FORM: Readonly<Record<string, RegExp>> = {
  // Card forms: elements-inner-card, -payment, -cardNumber and the rest; link.com's own pages.
  // An address, a currency or a tax number is typed in some of these, never a
  // card; a buy button and a price table lead to a page of Stripe's own.
  "Stripe": /^js\.stripe\.com\/v3\/(?:elements-inner-(?:payment-method-messaging|affirm-message|afterpay-message|express-checkout|payment-request|link-authentication|contact-details|address|autocomplete-suggestions|currency-selector|tax-id)|buy-button-app|pricing-table-app|link-login-inner|controller|m-outer|hcaptcha-invisible|human-security)\b/,
  // Card forms: smart/card-fields, smart/card-field, altpayfields, smart/wallet, smart/saved-payment-methods.
  "PayPal": /^www\.(?:sandbox\.)?paypal\.com\/(?:smart\/(?:buttons?|pixel|menu|modal|qrcode|installments)|credit-presentment)(?:[/?]|$)/,
  // The button and its sheet: a card is entered in Google's own window.
  "Google Pay": /^pay\.google\.com\//,
  "Affirm": /\/apps\/toast\b/,
};

/**
 * The element each pay-later company's manual has a shop put its message in,
 * where the address of the frame inside is not published. The page places the
 * element, so it is its word, and it is taken for one thing only: that this
 * company's frame is a message. It holds because these companies take payment
 * in their own window or frame, and a press there asks whatever is around it.
 */
export const MESSAGE_ELEMENTS: Readonly<Record<string, readonly string[]>> = {
  "klarna-placement": ["Klarna"],
  ".affirm-as-low-as": ["Affirm"],
  ".affirm-product-modal": ["Affirm"],
  ".affirm-site-modal": ["Affirm"],
  "afterpay-placement": ["Afterpay"],
  "square-placement": ["Afterpay", "Square", "Cash App"],
};

/** The company whose card form this frame is, or null. */
export function cardFrameOf(frame: PageFrame): string | null {
  const company = moneyHostOfUrl(frame.src);
  if (!company) return null;
  const { host, pathname } = new URL(frame.src);
  if (NO_CARD_FORM[company]?.test(`${host}${pathname}`)) return null;
  return frame.holder.some((name) => MESSAGE_ELEMENTS[name]?.includes(company)) ? null : company;
}

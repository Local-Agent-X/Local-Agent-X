/**
 * Whether a press is a payment step, decided from facts: whose host the page,
 * a frame or a form's address is on (net/payment-companies.ts), whether the
 * page shows a field the browser fills with a card (`autocomplete="cc-…"`),
 * and what the browser itself does with the element pressed
 * (payment-page-script.ts). The button's words are not read: they are in any
 * language and say whatever the page likes.
 *
 * Two kinds of fact:
 *   - about the press: it goes into a payment company's frame or form, or on
 *     a wallet's own button. It asks wherever it is;
 *   - about the page: it belongs to a payment company, or it takes card
 *     details. There every press asks unless the browser alone answers it (a
 *     link to another page, putting the cursor in a field, a checkbox).
 *
 * The page supplies the second half of these facts, so they only ever add a
 * reason. A page once seen taking card details keeps asking while the agent
 * is on it, whatever it shows next, and one that stops answering asks too
 * (press-guard.ts).
 *
 * What this cannot know: a shop that charges a saved card behind a button with
 * no card field, no payment company and an unfamiliar name looks like any
 * other button.
 */
import { moneyHostOfUrl } from "../net/payment-companies.js";
import { isLoopbackHost } from "../security/layer/ip-classification.js";

export interface PressFacts {
  /** The page, as the outermost document the script could read says. */
  url: string;
  cardField: boolean;
  /** Addresses of the frames on screen whose documents are another site's. */
  frames: string[];
  /** The frame pressed, when the press lands in one it cannot see into. */
  pressedFrame: string;
  /** The browser alone answers this press: nothing is submitted or run by a button. */
  inert: boolean;
  wallet: boolean;
  /** Where the form around the element sends. */
  formTo: string;
  label: string;
  tag: string;
  /** The element's id and name. */
  ident: string;
}

/** Frames of a payment company that hold a button or a line of text, by the
 *  address they load. They are on ordinary product pages, so having one on
 *  screen does not make every press there a payment; pressing the frame
 *  itself does. An address not known here counts as a card form. */
const BUTTON_OR_MESSAGE_FRAME: Readonly<Record<string, RegExp>> = {
  "Stripe": /\/elements-inner-(?:payment-method-messaging|express-checkout|payment-request)\b/,
  "PayPal": /^\/(?:smart\/buttons?|credit-presentment)\b/,
};

function cardFrameOf(src: string): string | null {
  const company = moneyHostOfUrl(src);
  if (!company) return null;
  return BUTTON_OR_MESSAGE_FRAME[company]?.test(new URL(src).pathname) ? null : company;
}

/** Why the page itself makes a press a payment step, or null. The owner's own
 *  app on this machine is not a shop: a card form under development asks for
 *  nothing here. */
export function paymentPageReason(facts: Pick<PressFacts, "url" | "cardField" | "frames">): string | null {
  const company = moneyHostOfUrl(facts.url);
  if (company) return `it is on a page of ${company}, which holds or moves money`;
  let host = "";
  try { host = new URL(facts.url).hostname; } catch { /* no address: judged by the rest */ }
  if (isLoopbackHost(host.replace(/^\[|\]$/g, ""))) return null;
  if (facts.cardField) return "the page takes card details";
  const frame = facts.frames.map(cardFrameOf).find(Boolean);
  return frame ? `the page shows ${frame}'s card form` : null;
}

/** Why this press is a payment step, or null when it is none. `pageReason` is
 *  paymentPageReason, or what it was when the page was last read. */
export function paymentPressReason(facts: PressFacts, pageReason: string | null): string | null {
  const frame = facts.pressedFrame ? moneyHostOfUrl(facts.pressedFrame) : null;
  if (frame) return `it lands in ${frame}'s own payment button or form`;
  if (facts.wallet) return "it is a wallet's own pay button";
  if (moneyHostOfUrl(facts.url)) return pageReason;
  if (facts.inert) return null;
  const sendsTo = facts.formTo ? moneyHostOfUrl(facts.formTo) : null;
  return sendsTo ? `it sends a form to ${sendsTo}` : pageReason;
}

/** The page a fact belongs to: its address without the query, keeping a route
 *  an app holds in the hash. */
export function pageKeyOf(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}${/^#!?\//.test(u.hash) ? u.hash : ""}`;
  } catch { return url; }
}

/** The facts as a script returned them, or null when they are not facts. */
export function asPressFacts(raw: unknown): PressFacts | null {
  const f = raw as Partial<Record<keyof PressFacts, unknown>> | null;
  if (!f || typeof f !== "object" || typeof f.url !== "string" || typeof f.inert !== "boolean" || typeof f.cardField !== "boolean" || !Array.isArray(f.frames)) return null;
  const text = (v: unknown): string => (typeof v === "string" ? v : "");
  return {
    url: f.url, cardField: f.cardField, inert: f.inert, wallet: f.wallet === true,
    frames: f.frames.filter((s): s is string => typeof s === "string"),
    pressedFrame: text(f.pressedFrame), formTo: text(f.formTo), label: text(f.label), tag: text(f.tag), ident: text(f.ident),
  };
}

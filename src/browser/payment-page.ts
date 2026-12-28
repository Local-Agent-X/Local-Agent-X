/**
 * Whether a press is a payment step, decided from facts: whose host the page,
 * a frame or a form's address is on (net/payment-companies.ts), whether the
 * page shows a field for a card (card-field-words.ts) or a payment company's
 * card form (payment-frames.ts), and what the browser itself does with the
 * element pressed (payment-page-script.ts).
 *
 * Two kinds of fact:
 *   - about the press: it goes into a payment company's frame or form, on a
 *     wallet's own button, or into a frame nobody can look into. It asks
 *     wherever it is;
 *   - about the page: it belongs to a payment company, or it takes card
 *     details. There every press asks unless the browser alone answers it
 *     (putting the cursor in a field, a checkbox, a choice). A link is not one
 *     of those there: a script can pay on its click, and does in some shops.
 *     On a page that takes no card a link only leads somewhere.
 *
 * A button's words never say that a press is safe, being in any language and
 * whatever the page likes, with one exception that needs the facts first: the
 * submit of a form of its own that holds a field to type in and no card, called
 * what a promo code or a search is called ("Apply coupon"). "+", "Close",
 * "Accept cookies" or "Edit address" beside a card form are buttons like any
 * other as far as the facts go, so they ask.
 *
 * The page supplies the second half of these facts. A page once seen taking
 * card details keeps asking while the agent is on it, whatever it shows next,
 * and the site's next pages do for a while (payment-memory.ts); a page that
 * can't be read asks too (press-guard.ts).
 *
 * What this cannot know: a shop that charges a saved card behind a button with
 * no card field, no payment company and an unfamiliar name looks like any
 * other button; so does a card form drawn on a canvas, or in a frame that was
 * sent to a payment company by a redirect.
 */
import { isPublicPageOfCompany, moneyHostOfUrl } from "../net/payment-companies.js";
import { isLoopbackHost } from "../security/layer/ip-classification.js";
import { cardFrameOf, type PageFrame } from "./payment-frames.js";

/** What the card fields on a page are for; several may stand in one. */
export interface CardSigns { field: boolean; number: boolean; expiry: boolean; code: boolean }

export interface PressFacts {
  /** The page, as the outermost document the script could read says. */
  url: string;
  card: CardSigns;
  /** The frames on screen whose documents are another site's. */
  frames: PageFrame[];
  /** An element that shows nothing of its inside is called a card form. */
  sealedCard: boolean;
  /** The press lands in another site's frame, and where that is from. */
  inFrame: boolean;
  pressedFrame: string;
  /** What is under the press in that frame was read too. */
  frameRead: boolean;
  /** The browser alone answers this press: nothing is submitted or run by a button. */
  inert: boolean;
  /** It is inert as a link to another page. */
  link: boolean;
  /** It submits a form of its own: a field to type in, and no card in it. */
  ownForm: boolean;
  wallet: boolean;
  /** Where the form around the element sends. */
  formTo: string;
  label: string;
  tag: string;
  /** The element's id and name. */
  ident: string;
}

/** What the submit of a promo code, a delivery estimate or a search is called. */
const NO_PAYMENT_SUBMIT =
  /^(?:apply|redeem|check|find|search|look ?up|calculate|estimate|update)(?: (?:a|my|the|your))?(?: (?:promo(?:tion(?:al)?)?|discount|coupon|voucher|gift ?card|code|shipping|delivery|address|post ?code|zip(?: code)?|store|cart|basket|quantity|tax(?:es)?))*$/i;

const hostOf = (url: string): string => { try { return new URL(url).hostname.replace(/^\[|\]$/g, ""); } catch { return ""; } };

/** The owner's own app on this machine is not a shop: a card form under
 *  development asks for nothing. */
export const isOwnApp = (url: string): boolean => isLoopbackHost(hostOf(url));

/** The company whose money page this is, or null; its public pages (prices,
 *  articles) are a page like another except that a button there still asks. */
export function moneyPageReason(url: string): string | null {
  const company = moneyHostOfUrl(url);
  return company ? `it is on a page of ${company}, which holds or moves money` : null;
}

/** Why the page can take a card, or null. */
export function cardPageReason(facts: Pick<PressFacts, "url" | "card" | "frames" | "sealedCard">): string | null {
  if (isOwnApp(facts.url)) return null;
  const { card } = facts;
  if (card.field || (card.number && (card.expiry || card.code)) || facts.sealedCard) return "the page takes card details";
  const frame = facts.frames.map(cardFrameOf).find(Boolean);
  return frame ? `the page shows ${frame}'s card form` : null;
}

/** What is known of the page a press is on: that it takes a card now or did
 *  while the agent was on it, or that the tab took one on this site just before. */
export interface PageReasons { card: string | null; before: string | null }

/** Why this press is a payment step, or null when it is none. */
export function paymentPressReason(facts: PressFacts, page: PageReasons): string | null {
  const frame = facts.inFrame ? moneyHostOfUrl(facts.pressedFrame) : null;
  if (frame) return `it lands in ${frame}'s own payment button or form`;
  if (facts.wallet) return "it is a wallet's own pay button";
  const company = moneyPageReason(facts.url);
  if (company && !isPublicPageOfCompany(facts.url)) return company;
  if (facts.inFrame && !facts.frameRead && !isOwnApp(facts.url)) {
    return `it lands in a frame ${facts.pressedFrame ? `from ${hostOf(facts.pressedFrame)} ` : ""}that could not be read`;
  }
  if (facts.inert && !(facts.link && page.card)) return null;
  const sendsTo = facts.formTo ? moneyHostOfUrl(facts.formTo) : null;
  if (sendsTo) return `it sends a form to ${sendsTo}`;
  if (facts.ownForm && NO_PAYMENT_SUBMIT.test(facts.label)) return null;
  return page.card ?? page.before ?? company;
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
  if (!f || typeof f !== "object" || typeof f.url !== "string" || typeof f.inert !== "boolean" || !f.card || typeof f.card !== "object" || !Array.isArray(f.frames)) return null;
  const text = (v: unknown): string => (typeof v === "string" ? v : "");
  return {
    url: f.url, ...asSurface(f), sealedCard: f.sealedCard === true,
    inFrame: f.inFrame === true, pressedFrame: text(f.pressedFrame), frameRead: f.frameRead === true,
    inert: f.inert, link: f.link === true, ownForm: f.ownForm === true, wallet: f.wallet === true,
    formTo: text(f.formTo), label: text(f.label), tag: text(f.tag), ident: text(f.ident),
  };
}

/** The card fields and frames of a page, or of a part of one. */
export type CardSurface = Pick<PressFacts, "card" | "frames">;

export function asSurface(raw: unknown): CardSurface {
  const { card, frames } = raw as { card?: Partial<CardSigns>; frames?: unknown };
  const on = (k: keyof CardSigns): boolean => card?.[k] === true;
  return {
    card: { field: on("field"), number: on("number"), expiry: on("expiry"), code: on("code") },
    frames: (Array.isArray(frames) ? frames : []).filter((f): f is PageFrame => typeof f?.src === "string")
      .map((f) => ({ src: f.src, holder: Array.isArray(f.holder) ? f.holder.map(String) : [] })),
  };
}

/** Two parts of one page: a number in one frame and its expiry in the next are
 *  one card form. */
export function joinSurfaces(a: CardSurface, b: CardSurface): CardSurface {
  const on = (k: keyof CardSigns): boolean => a.card[k] || b.card[k];
  return { card: { field: on("field"), number: on("number"), expiry: on("expiry"), code: on("code") }, frames: [...a.frames, ...b.frames] };
}

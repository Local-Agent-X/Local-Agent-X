/**
 * Whether a press is a payment step, decided from facts: whose host the page,
 * a frame or a form's address is on (net/payment-companies.ts), whether the
 * page or a frame in it shows a field for a card (card-field-words.ts) or is a
 * payment company's card form (payment-frames.ts), and what the browser itself
 * does with the element pressed (payment-page-script.ts).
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
 * submit of a form of its own that holds a field for words and no card, called
 * what a promo code or a search is called ("Apply coupon") in every way it is
 * called anything. "+", "Close",
 * "Accept cookies" or "Edit address" beside a card form are buttons like any
 * other as far as the facts go, so they ask.
 *
 * The page supplies the second half of these facts. A page once seen taking
 * card details keeps asking while the agent is on it, whatever it shows next,
 * and the site's next pages do for a while (payment-memory.ts). Those show no
 * card, so there what only opens or closes a part of the page is let be. A page
 * that can't be read asks too (press-guard.ts), and one with a frame on screen
 * that can't be and that a person could type in.
 *
 * The owner's own app on this machine is judged by the same facts as any other
 * page: a button there that might pay asks too (the owner, 2026-12-28). What it
 * never asks over is the language a button is in (`isOwnApp`, read by the gates
 * that go by names).
 *
 * What this cannot know: a shop that charges a saved card behind a button with
 * no card field, no payment company and an unfamiliar name looks like any
 * other button; so does a card form drawn on a canvas.
 */
import { isPublicPageOfCompany, moneyHostOfUrl } from "../net/payment-companies.js";
import { isLoopbackHost } from "../security/layer/ip-classification.js";
import { cardFrameOf, type PageFrame } from "./payment-frames.js";
import type { ControlFacts } from "./control-facts.js";

/** What the card fields on a page are for; several may stand in one. */
export interface CardSigns { field: boolean; number: boolean; expiry: boolean; code: boolean }

export interface PressFacts {
  /** The page, as the outermost document the script could read says. */
  url: string;
  card: CardSigns;
  /** The frames on screen, by the address each is at. */
  frames: PageFrame[];
  /** The frames on screen that take input and gave no answer: their addresses,
   *  as the page has them. */
  unread: string[];
  /** The press lands in another site's frame, and where that is from. */
  inFrame: boolean;
  pressedFrame: string;
  /** What is under the press in that frame was read too. */
  frameRead: boolean;
  /** The browser alone answers this press: nothing is submitted or run by a button. */
  inert: boolean;
  /** It is inert as a link to another page. */
  link: boolean;
  /** It submits a form of its own, where that form says: a field for words,
   *  and no card in it. */
  ownForm: boolean;
  /** It sends no form and opens or closes a part of the page. */
  opens: boolean;
  wallet: boolean;
  /** Where the form around the element sends. */
  formTo: string;
  label: string;
  /** All it is called: what is read on it, and what it is announced as. */
  names: string[];
  tag: string;
  /** The element's id and name. */
  ident: string;
  /** The control the press lands on, as the snapshot names one; a label comes
   *  with its field. Empty for plain text, null when it could not be read. */
  controls: ControlFacts[] | null;
  /** What the page says of a payment (payment-stated.ts), where it was asked for. */
  stated?: string;
}

/** What the submit of a promo code, a delivery estimate or a search is called. */
const NO_PAYMENT_SUBMIT =
  /^(?:apply|redeem|check|find|search|look ?up|calculate|estimate)(?: (?:a|my|the|your))?(?: (?:promo(?:tion(?:al)?)?|discount|coupon|voucher|gift ?card|code|shipping|delivery|address|post ?code|zip(?: code)?|store|tax(?:es)?))*$/i;

const hostOf = (url: string): string => { try { return new URL(url).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, ""); } catch { return ""; } };

/** The owner's own app on this machine: a button's language alone is no reason to
 *  ask there. That it might pay is, as anywhere. `url` is the browser's word on
 *  where the page is, never the page's. A name under .localhost is this machine by standard
 *  (RFC 6761), and Chromium asks no resolver about one. */
export function isOwnApp(url: string): boolean {
  const host = hostOf(url);
  return isLoopbackHost(host) || host.endsWith(".localhost");
}

/** The company whose money page this is, or null; its public pages (prices,
 *  articles) are a page like another except that a button there still asks. */
export function moneyPageReason(url: string): string | null {
  const company = moneyHostOfUrl(url);
  return company ? `it is on a page of ${company}, which holds or moves money` : null;
}

/** Why the page can take a card, or null. */
export function cardPageReason(facts: Pick<PressFacts, "url" | "card" | "frames">): string | null {
  const { card } = facts;
  if (card.field || (card.number && (card.expiry || card.code))) return "the page takes card details";
  const frame = facts.frames.map(cardFrameOf).find(Boolean);
  return frame ? `the page shows ${frame}'s card form` : null;
}

/** What is known of the page a press is on: that it takes a card now or did
 *  while the agent was on it, or that this site took one, or led to a payment,
 *  just before. */
export interface PageReasons { card: string | null; before: string | null }

/** Why this press is a payment step, or null when it is none. */
export function paymentPressReason(facts: PressFacts, page: PageReasons): string | null {
  const frame = facts.inFrame ? moneyHostOfUrl(facts.pressedFrame) : null;
  if (frame) return `it lands in ${frame}'s own payment button or form`;
  if (facts.wallet) return "it is a wallet's own pay button";
  const company = moneyPageReason(facts.url);
  if (company && !isPublicPageOfCompany(facts.url)) return company;
  if (facts.inFrame && !facts.frameRead) {
    return `it lands in a frame ${facts.pressedFrame ? `from ${hostOf(facts.pressedFrame)} ` : ""}that could not be read`;
  }
  if (facts.inert && !(facts.link && page.card)) return null;
  const sendsTo = facts.formTo ? moneyHostOfUrl(facts.formTo) : null;
  if (sendsTo) return `it sends a form to ${sendsTo}`;
  if (facts.ownForm && facts.names.length > 0 && facts.names.every((name) => NO_PAYMENT_SUBMIT.test(name))) return null;
  return page.card ?? company ?? unreadFrameReason(facts) ?? (facts.opens ? null : page.before);
}

/** A press that hands the payment to a company: its own button or form. */
export const beginsPayment = (facts: PressFacts): boolean =>
  facts.wallet || moneyHostOfUrl(facts.inFrame ? facts.pressedFrame : facts.formTo) !== null;

function unreadFrameReason({ unread }: PressFacts): string | null {
  if (unread.length === 0) return null;
  const host = unread.map(hostOf).find(Boolean);
  return `the page shows a frame ${host ? `from ${host} ` : ""}that could not be read`;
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
    url: f.url, ...asSurface(f),
    inFrame: f.inFrame === true, pressedFrame: text(f.pressedFrame), frameRead: f.frameRead === true,
    inert: f.inert, link: f.link === true, ownForm: f.ownForm === true, opens: f.opens === true, wallet: f.wallet === true,
    formTo: text(f.formTo), label: text(f.label), names: Array.isArray(f.names) ? f.names.map(String) : [], tag: text(f.tag), ident: text(f.ident),
    controls: Array.isArray(f.controls) ? (f.controls as ControlFacts[]).filter((c) => typeof c?.name === "string" && typeof c.tag === "string") : null,
    ...(typeof f.stated === "string" ? { stated: f.stated } : {}),
  };
}

/** The card fields and frames of a page, or of a part of one. What was not
 *  read is known to the reader, not to the page. */
export type CardSurface = Pick<PressFacts, "card" | "frames" | "unread">;

export function asSurface(raw: unknown): CardSurface {
  const { card, frames } = raw as { card?: Partial<CardSigns>; frames?: unknown };
  const on = (k: keyof CardSigns): boolean => card?.[k] === true;
  return {
    card: { field: on("field"), number: on("number"), expiry: on("expiry"), code: on("code") },
    frames: (Array.isArray(frames) ? frames : []).filter((f): f is PageFrame => typeof f?.src === "string")
      .map((f) => ({ src: f.src, holder: Array.isArray(f.holder) ? f.holder.map(String) : [] })),
    unread: [],
  };
}

/** Two parts of one page: a number in one frame and its expiry in the next are
 *  one card form. */
export function joinSurfaces(a: CardSurface, b: CardSurface): CardSurface {
  const on = (k: keyof CardSigns): boolean => a.card[k] || b.card[k];
  return { card: { field: on("field"), number: on("number"), expiry: on("expiry"), code: on("code") }, frames: [...a.frames, ...b.frames], unread: [...a.unread, ...b.unread] };
}

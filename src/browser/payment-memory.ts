/**
 * What the agent's tab was last seen to be, for the payment check: a page that
 * took a card stays a payment page while the agent is on that address, and the
 * next pages of that site stay payment steps for a while. A shop's review page
 * ("Bestellung abschicken") shows no card field; that the tab just took a card
 * on that site is what makes its button a payment.
 *
 * It ends when the tab is on another site, or when no page of this one has
 * shown a card for AFTER_CARD_MS. A payment company's own page in between (a
 * bank's check, a wallet's window) doesn't end it: the shop is come back to.
 *
 * Kept per tab, so what one tab does says nothing about another. A tab opened
 * from the card page starts with nothing known.
 */
import { registrableDomain } from "./registrable-domain.js";
import { cardPageReason, moneyPageReason, pageKeyOf, type PageReasons, type PressFacts } from "./payment-page.js";

/** A browser tab: Playwright's page, or the in-app view's id. */
export type Tab = object | string;

export const AFTER_CARD_MS = 15 * 60_000;
const MOST_VIEWS = 200;

interface Seen {
  /** The page last read, and where the backend had the tab then. */
  page: string;
  backendUrl: string;
  card: string | null;
  /** The site a card was last seen on, and when. */
  cardSite: { site: string; at: number } | null;
}

let pages = new WeakMap<object, Seen>();
const views = new Map<string, Seen>();

const seenIn = (tab: Tab): Seen | undefined => (typeof tab === "string" ? views.get(tab) : pages.get(tab));

function keep(tab: Tab, seen: Seen): void {
  if (typeof tab !== "string") { pages.set(tab, seen); return; }
  views.delete(tab);
  views.set(tab, seen);
  if (views.size > MOST_VIEWS) views.delete(views.keys().next().value!);
}

function siteOf(url: string): string {
  try { const { hostname } = new URL(url); return registrableDomain(hostname) ?? hostname; } catch { return ""; }
}

const tookCardBefore = (seen: Seen | undefined, url: string): string | null =>
  seen?.cardSite && seen.cardSite.site === siteOf(url) && Date.now() - seen.cardSite.at < AFTER_CARD_MS
    ? `this tab took card details on ${seen.cardSite.site} just before` : null;

/** Note the page a press was read on, and say what is known of it. */
export function notePage(tab: Tab, facts: PressFacts, backendUrl: string): PageReasons {
  const page = pageKeyOf(facts.url);
  const seen = seenIn(tab);
  const shows = cardPageReason(facts);
  const before = tookCardBefore(seen, facts.url);
  const card = shows ?? (seen?.page === page ? seen.card : null);
  const passing = moneyPageReason(facts.url) !== null;
  const cardSite = shows ? { site: siteOf(facts.url), at: Date.now() } : before || passing ? seen?.cardSite ?? null : null;
  keep(tab, { page, backendUrl, card, cardSite });
  return { card, before };
}

/** Why a page that can't be read now is a payment page: by what it was when it
 *  was last read, or by whose it is. `read` is false when it never was. */
export function pageUnread(tab: Tab, url: string): { read: boolean; why: string | null } {
  const seen = seenIn(tab);
  // The in-app view's address is the one it last reported, which may be behind
  // the page: only its having changed since says the page was left.
  const same = seen !== undefined && (seen.page === pageKeyOf(url) || seen.backendUrl === url);
  return { read: same, why: moneyPageReason(url) ?? (same ? seen.card : null) ?? tookCardBefore(seen, url) };
}

/** Test seam. */
export function _resetPaymentMemoryForTest(): void { pages = new WeakMap(); views.clear(); }

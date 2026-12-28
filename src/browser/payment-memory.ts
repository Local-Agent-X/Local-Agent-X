/**
 * What the payment check remembers between presses.
 *
 * Of a tab: the page it was last read on, which stays a payment page while the
 * agent is on that address once it has taken a card.
 *
 * Of a session: the sites that took a card, each with its own clock. A shop's
 * review page ("Bestellung abschicken") shows no card field; that this session
 * was just on a page of the site that took one is what makes its button a
 * payment. The way there leads through other places (a bank's code page, the
 * mail the code came in) and other tabs (a window the shop opens, one the agent
 * opens itself), so where else the session has been ends nothing: only time does.
 *
 * AFTER_CARD_MS is half an hour from when the site last showed a card. A bank's
 * check may stand open for ten minutes, a code can take minutes to arrive by
 * mail, and the owner's own answers to questions on the way take what they
 * take; a clock that runs out in between lets the order through unasked. What
 * a longer one costs is small: on these pages links, and what only opens or
 * closes a part of the page, are not asked about (payment-page.ts).
 */
import type { Page } from "playwright";
import { registrableDomain } from "./registrable-domain.js";
import { cardPageReason, moneyPageReason, pageKeyOf, type PageReasons, type PressFacts } from "./payment-page.js";

/** A browser tab: Playwright's page, or the in-app view's id. */
type Tab = Page | string;

export const AFTER_CARD_MS = 30 * 60_000;
const MOST_VIEWS = 200;
const MOST_SESSIONS = 500;
const MOST_SITES = 50;

interface Seen {
  /** The page last read, and where the backend had the tab then. */
  page: string;
  backendUrl: string;
  card: string | null;
}

let pages = new WeakMap<Page, Seen>();
const views = new Map<string, Seen>();
/** Session → site → when the site last showed a card. */
const cardSites = new Map<string, Map<string, number>>();

const seenIn = (tab: Tab): Seen | undefined => (typeof tab === "string" ? views.get(tab) : pages.get(tab));

/** Put last, dropping the oldest past `most`. */
function putLast<V>(map: Map<string, V>, key: string, value: V, most: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > most) map.delete(map.keys().next().value!);
}

function siteOf(url: string): string {
  try { const { hostname } = new URL(url); return registrableDomain(hostname) ?? hostname; } catch { return ""; }
}

function noteCardSite(sessionId: string, url: string): void {
  const sites = cardSites.get(sessionId) ?? new Map<string, number>();
  putLast(sites, siteOf(url), Date.now(), MOST_SITES);
  putLast(cardSites, sessionId, sites, MOST_SESSIONS);
}

function tookCardBefore(sessionId: string, url: string): string | null {
  const site = siteOf(url), at = cardSites.get(sessionId)?.get(site);
  return at !== undefined && Date.now() - at < AFTER_CARD_MS ? `${site} took card details in this session a short while ago` : null;
}

/** Note the page a press was read on, and say what is known of it. */
export function notePage(sessionId: string, tab: Tab, facts: PressFacts, backendUrl: string): PageReasons {
  const page = pageKeyOf(facts.url);
  const seen = seenIn(tab);
  const before = tookCardBefore(sessionId, facts.url);
  const shows = cardPageReason(facts);
  if (shows) noteCardSite(sessionId, facts.url);
  const card = shows ?? (seen?.page === page ? seen.card : null);
  const now = { page, backendUrl, card };
  if (typeof tab === "string") putLast(views, tab, now, MOST_VIEWS); else pages.set(tab, now);
  return { card, before };
}

/** Why a page that can't be read now is a payment page: by what it was when it
 *  was last read, or by whose it is. `read` is false when it never was. */
export function pageUnread(sessionId: string, tab: Tab, url: string): { read: boolean; why: string | null } {
  const seen = seenIn(tab);
  // The in-app view's address is the one it last reported, which may be behind
  // the page: only its having changed since says the page was left.
  const same = seen !== undefined && (seen.page === pageKeyOf(url) || seen.backendUrl === url);
  return { read: same, why: moneyPageReason(url) ?? (same ? seen.card : null) ?? tookCardBefore(sessionId, url) };
}

/** Test seam. */
export function _resetPaymentMemoryForTest(): void { pages = new WeakMap(); views.clear(); cardSites.clear(); }

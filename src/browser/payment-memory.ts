/**
 * What the payment check remembers between presses.
 *
 * Of a tab: the page it was last read on, which stays a payment page while the
 * agent is on that address once it has taken a card.
 *
 * Of a session: the sites that took a card or led to a payment, each with its
 * own clock. A shop's
 * review page ("Bestellung abschicken") shows no card field; that this session
 * was just on a page of the site that took one is what makes its button a
 * payment. The way there leads through other places (a bank's code page, the
 * mail the code came in) and other tabs (a window the shop opens, one the agent
 * opens itself), so where else the session has been ends nothing: only time does.
 *
 * A site led to a payment when one of its pages led the tab to a payment
 * company's page or to one that takes a card, by the browser's own list of
 * where the tab has been (an address someone typed was led to by nobody), or
 * when a payment company's button or form on it was pressed. The shop's last
 * button after PayPal's page looks like any other.
 *
 * AFTER_CARD_MS is half an hour from when the site last showed a card or led on. A bank's
 * check may stand open for ten minutes, a code can take minutes to arrive by
 * mail, and the owner's own answers to questions on the way take what they
 * take; a clock that runs out in between lets the order through unasked. What
 * a longer one costs is small: on these pages links, and what only opens or
 * closes a part of the page, are not asked about (payment-page.ts).
 */
import type { Page } from "playwright";
import { registrableDomain } from "./registrable-domain.js";
import { isPublicPageOfCompany } from "../net/payment-companies.js";
import { cardPageReason, isOwnApp, moneyPageReason, pageKeyOf, type PageReasons, type PressFacts } from "./payment-page.js";
import type { TabStep } from "./isolated-read.js";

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
type Why = "took card details" | "led to a payment page";
/** Session → site → what it last did, and when. */
const paymentSites = new Map<string, Map<string, { why: Why; at: number }>>();
/** Tab → the steps in it already gone by, by the browser's own number. */
let pageSteps = new WeakMap<Page, Set<number>>();
const viewSteps = new Map<string, Set<number>>();
/** Tab → the tab whose page opened it. */
let pageOpeners = new WeakMap<Page, Tab>();
const viewOpeners = new Map<string, Tab>();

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

function noteSite(sessionId: string, url: string, why: Why): void {
  const site = siteOf(url);
  if (!site || isOwnApp(url)) return;
  const sites = paymentSites.get(sessionId) ?? new Map<string, { why: Why; at: number }>();
  putLast(sites, site, { why, at: Date.now() }, MOST_SITES);
  putLast(paymentSites, sessionId, sites, MOST_SESSIONS);
}

function paidBefore(sessionId: string, url: string): string | null {
  const site = siteOf(url), past = paymentSites.get(sessionId)?.get(site);
  return past && Date.now() - past.at < AFTER_CARD_MS ? `${site} ${past.why} in this session a short while ago` : null;
}

/** A payment company's button or form on this page was pressed. */
export const notePaymentBegun = (sessionId: string, url: string): void => noteSite(sessionId, url, "led to a payment page");

export function noteOpened(tab: Tab, opener: Tab): void {
  if (typeof tab === "string") putLast(viewOpeners, tab, opener, MOST_VIEWS); else pageOpeners.set(tab, opener);
}
export const openerOf = (tab: Tab): Tab | undefined => (typeof tab === "string" ? viewOpeners.get(tab) : pageOpeners.get(tab));

const isCompanyPage = (url: string): boolean => moneyPageReason(url) !== null && !isPublicPageOfCompany(url);

/** The site whose page led to the nth step: past the company's own pages and
 *  others of the step's site. */
function noteLedTo(sessionId: string, steps: readonly TabStep[], n: number): void {
  for (let i = n; i > 0 && steps[i].led; i--) {
    const { url } = steps[i - 1], site = siteOf(url);
    if (!site || isCompanyPage(url) || site === siteOf(steps[n].url)) continue;
    noteSite(sessionId, url, "led to a payment page");
    return;
  }
}

/** Note the payment companies' pages the tab has been to, each once. The one it
 *  is on counts for as long as it is there. */
export function noteSteps(sessionId: string, tab: Tab, steps: readonly TabStep[]): void {
  const gone = (typeof tab === "string" ? viewSteps.get(tab) : pageSteps.get(tab)) ?? new Set<number>();
  steps.forEach(({ id, url, now }, n) => {
    if (isCompanyPage(url) && (now || !gone.has(id))) noteLedTo(sessionId, steps, n);
    gone.add(id);
  });
  if (typeof tab === "string") putLast(viewSteps, tab, gone, MOST_VIEWS); else pageSteps.set(tab, gone);
}

/** Note the page a press was read on, and say what is known of it. */
export function notePage(sessionId: string, tab: Tab, facts: PressFacts, backendUrl: string, steps: readonly TabStep[]): PageReasons {
  const page = pageKeyOf(facts.url);
  const seen = seenIn(tab);
  const before = paidBefore(sessionId, facts.url);
  const shows = cardPageReason(facts);
  if (shows) {
    noteSite(sessionId, facts.url, "took card details");
    noteLedTo(sessionId, steps, steps.findIndex((step) => step.now));
  }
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
  return { read: same, why: moneyPageReason(url) ?? (same ? seen.card : null) ?? paidBefore(sessionId, url) };
}

/** Test seam. */
export function _resetPaymentMemoryForTest(): void {
  pages = new WeakMap(); pageSteps = new WeakMap(); pageOpeners = new WeakMap();
  for (const map of [views, viewSteps, viewOpeners, paymentSites]) map.clear();
}

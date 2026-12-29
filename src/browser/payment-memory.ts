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
 * A site is where a payment is finished when a payment company's page, or one
 * that takes a card, led the tab on to it, by the browser's own list of where
 * the tab has been: the shop's last button after PayPal's page looks like any
 * other. A bank's own page may stand in between, so the shop the tab was at
 * before it paid counts again wherever the way leads back to it. Where the tab
 * came from says nothing: an invoice is opened from mail
 * or a search, and the way back there is a step back or an address, not a link.
 * A payment page in a window of its own leads nowhere, so there the page that
 * opened it counts, and so does one a payment company's button or form was
 * pressed on. Not known: a mail whose invoice link opened a new tab, which is
 * asked about like a shop that opened one; and a shop that ends the order on a
 * site the tab was never on, with a bank's page in between.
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
import { resolveBrowserSessionId } from "./session-owner-registry.js";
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
type Why = "took card details" | "led to a payment page" | "was reached from a payment page";
/** Session → site → what it last did, and when. */
const paymentSites = new Map<string, Map<string, { why: Why; at: number }>>();
/** The number of the step put before a tab's own for the page that opened it. */
export const OPENER_STEP = -1;
/** What is known of a tab's steps, each by the browser's own number. */
interface Been {
  /** Payment pages already noted. */
  gone: Set<number>;
  /** Pages that showed a card. */
  cards: Set<number>;
  /** Pages a payment page led to, already noted. */
  reached: Set<number>;
  /** The payment page the tab was last seen on, and its place in the list. */
  last?: { n: number; id: number; url: string };
}
let pageBeen = new WeakMap<Page, Been>();
const viewBeen = new Map<string, Been>();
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
  // Each of the owner's own apps on this machine is a site of its own: they
  // share the name and differ by the port.
  try { const { hostname, host } = new URL(url); return isOwnApp(url) ? host : registrableDomain(hostname) ?? hostname; } catch { return ""; }
}

/** A session, and the one whose browser it drives: a chat's workers press in its
 *  tabs, so what one of them paid is under way for all of them, at once. */
const sharingBrowser = (sessionId: string): Set<string> => new Set([sessionId, resolveBrowserSessionId(sessionId)]);

function noteSite(sessionId: string, url: string, why: Why): void {
  const site = siteOf(url);
  if (!site) return;
  for (const each of sharingBrowser(sessionId)) noteFor(each, site, why);
}

function noteFor(sessionId: string, site: string, why: Why): void {
  const sites = paymentSites.get(sessionId) ?? new Map<string, { why: Why; at: number }>();
  putLast(sites, site, { why, at: Date.now() }, MOST_SITES);
  putLast(paymentSites, sessionId, sites, MOST_SESSIONS);
}

/** What this session already saw the site of `url` do with a payment, or null. */
export function paidBefore(sessionId: string, url: string): string | null {
  const site = siteOf(url);
  const past = [...sharingBrowser(sessionId)].map((id) => paymentSites.get(id)?.get(site)).find((one) => one && Date.now() - one.at < AFTER_CARD_MS);
  return past ? `${site} ${past.why} in this session a short while ago` : null;
}

/** A chat that goes on from another, a linked chat and a worker keep asking where
 *  the first one would (session/passed-on-protections.ts). A copy, each site with
 *  its own time, so nothing is asked about for longer; of a site both know, the
 *  later. What either pays afterwards is its own. */
export function passOnPaymentSites(fromId: string, toId: string): void {
  const from = paymentSites.get(fromId);
  if (!from || fromId === toId) return;
  const sites = new Map<string, { why: Why; at: number }>();
  const both = [...(paymentSites.get(toId) ?? []), ...from].sort(([, a], [, b]) => a.at - b.at);
  for (const [site, { why, at }] of both) putLast(sites, site, { why, at }, MOST_SITES);
  putLast(paymentSites, toId, sites, MOST_SESSIONS);
}

/** A payment company's button or form on this page was pressed. */
export const notePaymentBegun = (sessionId: string, url: string): void => noteSite(sessionId, url, "led to a payment page");

export function noteOpened(tab: Tab, opener: Tab): void {
  if (typeof tab === "string") putLast(viewOpeners, tab, opener, MOST_VIEWS); else pageOpeners.set(tab, opener);
}
export const openerOf = (tab: Tab): Tab | undefined => (typeof tab === "string" ? viewOpeners.get(tab) : pageOpeners.get(tab));

function beenIn(tab: Tab): Been {
  const been = (typeof tab === "string" ? viewBeen.get(tab) : pageBeen.get(tab)) ?? { gone: new Set(), cards: new Set(), reached: new Set() };
  if (typeof tab === "string") putLast(viewBeen, tab, been, MOST_VIEWS); else pageBeen.set(tab, been);
  return been;
}

const isCompanyPage = (url: string): boolean => moneyPageReason(url) !== null && !isPublicPageOfCompany(url);

/** The way on from a payment page: `from` is the step after the one at `paid`.
 *  The first other site its pages led the tab to is where the payment is
 *  finished, or a bank's page on the way there; a site the tab was on before
 *  it paid, led back to further on, is the shop. A page the person went back
 *  to, or gave the address of, is neither, and nothing after it is. */
function noteReached(sessionId: string, been: Been, steps: readonly TabStep[], from: number, paid: string): void {
  const before = new Set(steps.slice(0, from).map(({ url }) => siteOf(url)));
  let first = "";
  for (let i = from; steps[i]?.led; i++) {
    const { id, url } = steps[i], site = siteOf(url);
    if (!site || isCompanyPage(url) || site === siteOf(paid)) continue;
    first ||= site;
    if (site !== first && !before.has(site)) continue;
    if (!been.reached.has(id)) noteSite(sessionId, url, "was reached from a payment page");
    been.reached.add(id);
  }
}

/** The page that opened this tab, when the tab came from it straight to the
 *  payment page at step n: a window that pays sends its own tab nowhere, and
 *  the shop behind it goes on. */
function noteOpener(sessionId: string, steps: readonly TabStep[], n: number): void {
  const opener = steps[0];
  if (opener?.id !== OPENER_STEP || isCompanyPage(opener.url) || siteOf(opener.url) === siteOf(steps[n].url)) return;
  const straight = steps.slice(1, n + 1).every(({ led, url }) => led && (!siteOf(url) || isCompanyPage(url) || siteOf(url) === siteOf(steps[n].url)));
  if (straight) noteSite(sessionId, opener.url, "led to a payment page");
}

/** Note where the payment pages in the tab's list led it. Called at every
 *  press, before the page is read. */
export function noteSteps(sessionId: string, tab: Tab, steps: readonly TabStep[]): void {
  const been = beenIn(tab), at = steps.findIndex((step) => step.now);
  if (at < 0) return;
  // A page that puts the next one in its own place leaves the list. What stands
  // there now came from it, unless a press was seen on an earlier page since.
  const { last } = been;
  if (last && steps[last.n]?.id !== last.id && at >= last.n) noteReached(sessionId, been, steps, last.n, last.url);
  if (last && (steps[last.n]?.id !== last.id || at < last.n)) been.last = undefined;
  steps.forEach(({ id, url, now }, n) => {
    if (!isCompanyPage(url) && !been.cards.has(id)) return;
    noteReached(sessionId, been, steps, n + 1, url);
    if (now || !been.gone.has(id)) noteOpener(sessionId, steps, n);
    been.gone.add(id);
    if (now) been.last = { n, id, url };
  });
}

/** Note the page a press was read on, and say what is known of it. */
export function notePage(sessionId: string, tab: Tab, facts: PressFacts, backendUrl: string, steps: readonly TabStep[]): PageReasons {
  const page = pageKeyOf(facts.url);
  const seen = seenIn(tab);
  const before = paidBefore(sessionId, facts.url);
  const shows = cardPageReason(facts);
  if (shows) {
    noteSite(sessionId, facts.url, "took card details");
    const at = steps.find((step) => step.now);
    if (at) { beenIn(tab).cards.add(at.id); noteSteps(sessionId, tab, steps); }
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
  pages = new WeakMap(); pageBeen = new WeakMap(); pageOpeners = new WeakMap();
  for (const map of [views, viewBeen, viewOpeners, paymentSites]) map.clear();
}

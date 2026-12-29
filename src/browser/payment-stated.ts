/**
 * What a page says of a payment: how much, who is paid, what for. For the card a
 * personal agent's paying press waits on (tools/browser-tools/stated-payment.ts),
 * which shows what the page states and says so where it states nothing.
 *
 * Read from what a page declares for machines (an Order or an Invoice in its
 * JSON-LD, a field marked as the transaction's amount) and from the lines it shows
 * that name themselves ("Order total", "Payee", "Invoice number"). Those names are
 * English. Nothing is worked out: a page that names two totals gives both, and a
 * lone sum with no name beside it is not taken for the amount. All of it is the
 * page's word, and none of it decides whether a press asks.
 *
 * Frames of another site are not read: their amount is theirs to show.
 */
import type { BrowserBackend } from "./backend.js";

const CODES = Intl.supportedValuesOf("currency").join("|");
/** A space is part of a number only before a group of three digits: what follows
 *  "$9.00 " may be a clock. */
const DIGITS = String.raw`(?:\d{1,3}(?:[\u00A0\u202F ]\d{3}(?!\d))+(?:[.,]\d+)?|\d(?:[\d.,']*\d)?)`;
/** A sum of money: a number beside a currency's sign or its code, or both. */
const SUM = String.raw`(?:(?:\p{Sc}|\b(?:${CODES})) ?${DIGITS}(?: ?(?:${CODES})\b)?|${DIGITS} ?(?:\p{Sc}|(?:${CODES})\b))`;

const sums = new RegExp(SUM, "gu");
/** Every sum these words name, each once. */
export const sumsIn = (words: string): string[] => [...new Set((words.match(sums) ?? []).map((sum) => sum.trim()))];

/** One thing a page states: what it calls it, and what it says. */
export interface Stated { called: string; says: string }
export interface PaymentStated { amounts: Stated[]; payees: Stated[]; purposes: Stated[]; title: string }

const TOTAL = String.raw`(?<!sub[- ]?)\b(?:grand total|order total|total due|total to pay|total amount|amount due|amount to pay|balance due|total)`;
const PAYEE = String.raw`^(?:pay to|payable to|paid to|payee|merchant|recipient|beneficiary|sold by|seller|billed by)$`;
const PURPOSE = String.raw`^(?:description|invoice(?: (?:no\.?|number|#))?|order (?:no\.?|number|#)|reference|payment reference|memo|purpose|payment for)$`;

/** What names the whole of a payment, before what may be a part of it. */
const WHOLE = String.raw`^(?:grand total|order total|total due|total to pay|amount due|amount to pay|balance due)`;
/** Most of each kind that is read, and that a card shows: it says how many it left out. */
const MOST = 20;
export const SHOWN_OF_EACH = 3;

/** The page script: a JSON text of PaymentStated. */
export const PAYMENT_STATED_SCRIPT = String.raw`(() => {
  const amounts = [], payees = [], purposes = [];
  const flat = (s) => String(s === undefined || s === null ? "" : s).replace(/\s+/g, " ").trim().slice(0, 300);
  const add = (list, called, says) => {
    const one = { called: flat(called), says: flat(says) };
    if (one.says && list.length < ${MOST} && !list.some((other) => other.says === one.says)) list.push(one);
  };
  const isPayee = new RegExp(${JSON.stringify(PAYEE)}, "i"), isPurpose = new RegExp(${JSON.stringify(PURPOSE)}, "i");
  const onlySum = new RegExp("^" + ${JSON.stringify(SUM)} + "$", "u");
  const named = (called, says) => {
    if (onlySum.test(flat(says))) return;
    if (isPayee.test(flat(called))) add(payees, called, says);
    else if (isPurpose.test(flat(called))) add(purposes, called, says);
  };
  const price = (p) => (p && typeof p === "object" ? [p.priceCurrency || p.currency, p.price !== undefined ? p.price : p.value].filter((v) => v !== undefined).join(" ") : p);
  const nameOf = (o) => (o && typeof o === "object" ? o.name : o);
  const declared = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 4) return;
    if (Array.isArray(node)) { node.slice(0, 50).forEach((n) => declared(n, depth + 1)); return; }
    declared(node["@graph"], depth + 1);
    const type = [].concat(node["@type"]).join(" ");
    if (!/\b(?:Order|Invoice)\b/.test(type)) return;
    add(amounts, "total", price(node.totalPaymentDue));
    add(payees, "seller", nameOf(node.seller || node.provider || node.broker));
    for (const item of [].concat(node.orderedItem || []).slice(0, 3)) add(purposes, "ordered", nameOf(item && item.orderedItem ? item.orderedItem : item));
    add(purposes, "description", node.description);
  };
  const total = new RegExp("(" + ${JSON.stringify(TOTAL)} + ")(?: ?\\([^)]{0,40}\\))?[\\s:.\\u2013-]{0,6}(" + ${JSON.stringify(SUM)} + ")", "giu");
  const readDocument = (doc, depth) => {
    for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) try { declared(JSON.parse(s.textContent), 0); } catch (e) { /* not JSON */ }
    for (const field of doc.querySelectorAll("input, textarea, select")) {
      if (/^(?:password|hidden)$/.test(field.type) || !field.value || field.getClientRects().length === 0) continue;
      const auto = field.getAttribute("autocomplete") || "";
      const label = flat(field.getAttribute("aria-label") || (field.labels && field.labels[0] && field.labels[0].textContent) || "").replace(/[:*]$/, "").trim();
      if (/\btransaction-amount\b/.test(auto)) {
        const unit = doc.querySelector('[autocomplete~="transaction-currency"]');
        add(amounts, label || "amount", [unit && unit.value, field.value].filter(Boolean).join(" "));
      } else if (/^amount$/i.test(label)) add(amounts, label, field.value);
      else named(label, field.value);
    }
    const shown = String((doc.body && doc.body.innerText) || "").slice(0, 200000);
    for (const hit of shown.matchAll(total)) add(amounts, hit[1], hit[2]);
    // A heading names a part of the page: what comes under it is no answer to it.
    const headings = new Set([...doc.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')].map((h) => flat(h.innerText)));
    const lines = shown.split(/[\n\t]+/).map(flat).filter(Boolean);
    lines.forEach((line, i) => {
      const at = line.indexOf(":");
      if (at > 0 && at < line.length - 1) named(line.slice(0, at), line.slice(at + 1));
      else if (line.endsWith(":") || !headings.has(line)) named(line.replace(/:$/, ""), lines[i + 1]);
    });
    if (depth < 2) for (const frame of doc.querySelectorAll("iframe, frame")) {
      let inner = null;
      try { inner = frame.getClientRects().length > 0 ? frame.contentDocument : null; } catch (e) { /* another site's */ }
      if (inner) readDocument(inner, depth + 1);
    }
  };
  readDocument(document, 0);
  const whole = new RegExp(${JSON.stringify(WHOLE)}, "i");
  if (amounts.length > ${SHOWN_OF_EACH}) amounts.sort((a, b) => Number(whole.test(b.called)) - Number(whole.test(a.called)));
  return JSON.stringify({ amounts, payees, purposes, title: flat(document.title) });
})()`;

/** The script's answer, checked; null when it is not one. */
export function asPaymentStated(raw: string): PaymentStated | null {
  let read: unknown;
  try {
    read = JSON.parse(raw);
    if (typeof read === "string") read = JSON.parse(read);
  } catch { return null; /* the page gave something else */ }
  const { amounts, payees, purposes, title } = (read ?? {}) as Partial<Record<keyof PaymentStated, unknown>>;
  if (!Array.isArray(amounts) || !Array.isArray(payees) || !Array.isArray(purposes)) return null;
  const list = (from: unknown[]): Stated[] => from.filter((s): s is Stated => typeof (s as Stated)?.called === "string" && typeof (s as Stated).says === "string").slice(0, MOST);
  return { amounts: list(amounts), payees: list(payees), purposes: list(purposes), title: typeof title === "string" ? title : "" };
}

/** Longer than a page takes that answers at all. */
const READ_MS = 3_000;

/** What the page states now, read apart from its own scripts; null when it can't be
 *  read, or not in time. */
export async function readPaymentStated(browser: Pick<BrowserBackend, "evaluate">): Promise<PaymentStated | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), READ_MS); });
  const read = (async () => asPaymentStated(await browser.evaluate(PAYMENT_STATED_SCRIPT, true)))().catch(() => null /* it cannot say */);
  try { return await Promise.race([read, late]); } finally { clearTimeout(timer); }
}

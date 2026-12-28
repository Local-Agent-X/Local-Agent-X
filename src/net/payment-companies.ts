/**
 * The companies whose hosts hold or move money, and the one answer to "does
 * this host handle their money or accounts" (`moneyHostOf`; whose host it is
 * at all is `paymentCompanyOf`). A host is a fact the network layer dials, not
 * something a page says about itself, so every payment check starts here:
 *   - a page on such a host is a financial page (browser/sensitive-pages.ts);
 *   - so is a press on one, and a frame or a form's target there makes a press
 *     on any page a payment (browser/payment-page.ts);
 *   - a call to one that isn't a read is a payment
 *     (tool-execution/payment-call-gate.ts).
 *
 * A company that is not here is not known, and nothing downstream claims
 * otherwise. Add one by the hosts it serves, never by what its pages say.
 */
import { canonicalizeHost } from "../security/layer/ip-classification.js";

/** Company → the hosts it owns; each covers its subdomains. A company that
 *  also hosts other people's shops is listed by its payment hosts only. */
const HOSTS_BY_COMPANY: Readonly<Record<string, readonly string[]>> = {
  "Stripe": ["stripe.com", "link.com"],
  "PayPal": ["paypal.com", "paypal.me", "braintreegateway.com", "braintree-api.com", "braintreepayments.com"],
  "Venmo": ["venmo.com"],
  "Square": ["squareup.com", "squareupsandbox.com", "square.link", "checkout.square.site", "web.squarecdn.com"],
  "Cash App": ["cash.app"],
  "Shopify payments": ["shopifycs.com", "checkout.pci.shopifyinc.com", "pay.shopify.com"],
  "Amazon Pay": ["pay.amazon.com", "payments.amazon.com"],
  "Google Pay": ["pay.google.com", "payments.google.com"],
  "Adyen": ["adyen.com", "adyenpayments.com"],
  "Authorize.net": ["authorize.net"],
  "Checkout.com": ["checkout.com"],
  "Worldpay": ["worldpay.com"],
  "Cybersource": ["cybersource.com"],
  "Klarna": ["klarna.com"],
  "Affirm": ["affirm.com"],
  "Afterpay": ["afterpay.com", "clearpay.co.uk"],
  "Mollie": ["mollie.com"],
  "Razorpay": ["razorpay.com"],
  "Paddle": ["paddle.com"],
  "GoCardless": ["gocardless.com"],
  "Plaid": ["plaid.com"],
  "Wise": ["wise.com", "transferwise.com"],
  "Revolut": ["revolut.com"],
  "Coinbase": ["coinbase.com"],
  "Chase": ["chase.com"],
  "Bank of America": ["bankofamerica.com"],
  "Wells Fargo": ["wellsfargo.com"],
  "Capital One": ["capitalone.com"],
  "Citi": ["citi.com"],
  "U.S. Bank": ["usbank.com"],
  "American Express": ["americanexpress.com"],
  "Fidelity": ["fidelity.com"],
  "Schwab": ["schwab.com"],
};

/**
 * The hosts of those companies that hold nothing but reading: manuals, help,
 * status and careers pages. They are the company's all the same
 * (`paymentCompanyOf`), and pressing something there neither pays nor touches
 * an account (`moneyHostOf`). Listed one by one, each covering its subdomains:
 * a host that is not here is asked about, and so are the developer sites that
 * are also a signed-in console with live keys (PayPal's, Square's, Schwab's).
 */
const READING_HOSTS: readonly string[] = [
  "docs.stripe.com", "status.stripe.com",
  "developers.braintreepayments.com",
  "help.venmo.com",
  "careers.squareup.com",
  "docs.adyen.com", "careers.adyen.com",
  "api-reference.checkout.com",
  "developer.worldpay.com", "docs.worldpay.com",
  "docs.klarna.com",
  "docs.affirm.com", "helpcenter.affirm.com",
  "developers.afterpay.com", "help.afterpay.com",
  "docs.mollie.com", "help.mollie.com", "jobs.mollie.com",
  "developer.paddle.com",
  "developer.gocardless.com",
  "docs.wise.com",
  "developer.revolut.com", "help.revolut.com",
  "docs.cdp.coinbase.com", "help.coinbase.com",
  "careers.bankofamerica.com", "jobs.citi.com", "careers.usbank.com", "jobs.fidelity.com",
];

/**
 * Where those companies show the public what they sell: prices, articles, help.
 * Signing in, paying and being paid are on other hosts of theirs, or on the
 * paths left out here. Each host by its whole name, never its subdomains.
 */
const PUBLIC_PAGES: ReadonlyArray<readonly [host: string, paths: RegExp]> = [
  ["stripe.com", /^/], ["plaid.com", /^/], ["adyen.com", /^/], ["checkout.com", /^/],
  ["paddle.com", /^/], ["gocardless.com", /^/], ["worldpay.com", /^/],
  ["braintreepayments.com", /^/], ["authorize.net", /^/], ["afterpay.com", /^/],
  ["mollie.com", /^\/(?!checkout\b|payscreen\b|paymentscreen\b)/],
  ["squareup.com", /^\/[a-z]{2}\/[a-z]{2}(?:\/|$)/],
];

/**
 * What these companies publish to be run on this machine, and the host each
 * one calls: an npm scope only its owner can publish to, a package or image by
 * its whole name (a Python module is the package with underscores), a program
 * by the name it is started with. From each
 * company's own page on its MCP server.
 */
const RUNS_ITS_API: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|[^\w-])@stripe\//i, "api.stripe.com"],
  [/(?:^|[\s\\/"'])stripe(?:\.exe)?["']?\s+mcp\b/i, "api.stripe.com"],
  [/(?:^|[^\w-])mcp\/stripe\b/i, "api.stripe.com"],
  [/(?:^|[^\w-])stripe[-_]agent[-_]toolkit\b/i, "api.stripe.com"],
  [/(?:^|[^\w-])@paypal\//i, "api.paypal.com"],
  [/(?:^|[^\w-])square[-_]mcp[-_]server\b/i, "connect.squareup.com"],
  [/(?:^|[^\w-])@paddle(?:hq)?\//i, "api.paddle.com"],
  [/(?:^|[^\w-])@coinbase\//i, "api.coinbase.com"],
  [/(?:^|[^\w-])(?:mcp\/razorpay\b|razorpay[-_]mcp[-_]server\b)/i, "api.razorpay.com"],
];

const COMPANY_BY_HOST: ReadonlyMap<string, string> = new Map(
  Object.entries(HOSTS_BY_COMPANY).flatMap(([company, hosts]) => hosts.map((host) => [host, company] as const)),
);

/** Every host on record, for tests that must cover each. */
export const PAYMENT_HOSTS: readonly string[] = [...COMPANY_BY_HOST.keys()];
export const PAYMENT_READING_HOSTS: readonly string[] = READING_HOSTS;

/** The company a host belongs to, or null when it is none known here. A host
 *  that names itself a bank (`bank.example.com`, `banking.example.com`) is
 *  taken at its word. */
export function paymentCompanyOf(rawHost: string): string | null {
  const host = canonicalizeHost(rawHost);
  for (let at = 0; at >= 0 && at < host.length;) {
    const company = COMPANY_BY_HOST.get(host.slice(at));
    if (company) return company;
    const dot = host.indexOf(".", at);
    at = dot < 0 ? -1 : dot + 1;
  }
  return /(^|\.)(bank|banking)\./.test(host) ? host : null;
}

/** The company whose money or accounts a host handles: any host of theirs but
 *  the ones that only hold reading. Null for those and for everyone else's. */
export function moneyHostOf(rawHost: string): string | null {
  const host = canonicalizeHost(rawHost);
  if (READING_HOSTS.some((reading) => host === reading || host.endsWith(`.${reading}`))) return null;
  return paymentCompanyOf(host);
}

/** Whether an address is one of their public pages, which anyone can open and
 *  nobody's account is on. */
export function isPublicPageOfCompany(rawUrl: string): boolean {
  try {
    const { hostname, pathname } = new URL(rawUrl);
    const host = canonicalizeHost(hostname).replace(/^www\./, "");
    return PUBLIC_PAGES.some(([name, paths]) => name === host && paths.test(pathname));
  } catch { return false; }
}

/** The payment hosts a command line or a setting names, wherever in it: an
 *  address, a bare host, or a package a company publishes. Only those come
 *  back, never another piece of the text, which can hold a secret. */
export function moneyHostsNamedIn(text: string): string[] {
  // Not after an `@`: that is someone's email address, unless a scheme came first.
  const written = [...text.matchAll(/https?:\/\/(?:[^\s/@"']*@)?([a-z0-9.-]+)|(?<![\w.@-])((?:[a-z0-9-]+\.)+[a-z]{2,})/gi)].map(([, inUrl, bare]) => (inUrl ?? bare).replace(/\.$/, ""));
  return [...written.filter((host) => moneyHostOf(host) !== null), ...RUNS_ITS_API.filter(([names]) => names.test(text)).map(([, host]) => host)];
}

/** The company whose money or accounts an address handles; null when it does
 *  not parse. */
export function moneyHostOfUrl(rawUrl: string): string | null {
  try { return moneyHostOf(new URL(rawUrl).hostname); } catch { return null; }
}

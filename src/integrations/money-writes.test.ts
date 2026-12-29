// Every call a connected service declares as spending has to be one this code
// can recognise: at a host the service serves, by the address the vendor
// documents. A path written down under the wrong host asked about nothing.
import { describe, expect, it } from "vitest";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { bodyDecides, moneyWriteOf, parseMoneyCall, pathMatches } from "./money-writes.js";
import { paymentCallReason } from "../tool-execution/payment-call-gate.js";
import { registrableDomain } from "../browser/registrable-domain.js";

const fill = (text: string): string => text.replace(/\{\{\w+\}\}/g, "acme").replace(/\*\*/g, "a/b").replace(/\*/g, "x1");
const declared = BUILTIN_INTEGRATIONS.flatMap((d) => {
  const { moneyWrites = "none" } = d;
  if (typeof moneyWrites === "string") return [];
  const own = new URL(fill(d.baseUrl)).host;
  return ("calls" in moneyWrites ? moneyWrites.calls : moneyWrites).map((call) => ({ name: d.name, own, call, ...parseMoneyCall(call) }));
});

/** The calls that buy, in each service's own words: a real address from its
 *  reference. A service with a declaration has at least one here. */
const DOCUMENTED: Record<string, Array<[string, string]>> = {
  shopify: [["POST", "https://acme.myshopify.com/admin/api/2026-07/orders/1/refunds.json"], ["POST", "https://acme.myshopify.com/admin/api/latest/orders/1/transactions.json"], ["POST", "https://acme.myshopify.com/admin/api/latest/recurring_application_charges.json"], ["POST", "https://acme.myshopify.com/admin/api/latest/gift_cards.json"]],
  stripe: [["POST", "https://api.stripe.com/v1/refunds"]],
  github: [["POST", "https://api.github.com/orgs/o/copilot/billing/selected_teams"], ["POST", "https://api.github.com/orgs/o/actions/hosted-runners"], ["PATCH", "https://api.github.com/organizations/o/settings/billing/budgets/b"]],
  vercel: [["POST", "https://api.vercel.com/v1/registrar/domains/a.com/buy"], ["POST", "https://api.vercel.com/v1/registrar/domains/a.com/renew"], ["POST", "https://api.vercel.com/v1/billing/buy"]],
  netlify: [["POST", "https://api.netlify.com/api/v1/accounts"], ["PUT", "https://api.netlify.com/api/v1/accounts/a"]],
  cloudflare: [["POST", "https://api.cloudflare.com/client/v4/accounts/a/registrar/registrations"], ["POST", "https://api.cloudflare.com/client/v4/user/subscriptions"], ["PUT", "https://api.cloudflare.com/client/v4/zones/z/subscriptions"], ["POST", "https://api.cloudflare.com/client/v4/accounts/a/bulk/subscriptions"]],
  supabase: [["POST", "https://api.supabase.com/v1/projects/r/read-replicas/setup"], ["PATCH", "https://api.supabase.com/v1/projects/r/billing/addons"], ["POST", "https://api.supabase.com/v1/projects/r/branches"]],
  twilio: [["POST", "https://api.twilio.com/2010-04-01/Accounts/AC1/IncomingPhoneNumbers.json"]],
  sendgrid: [["POST", "https://api.sendgrid.com/v3/ips"], ["POST", "https://api.sendgrid.com/v3/send_ips/ips"]],
  ebay: [["POST", "https://apiz.ebay.com/sell/fulfillment/v1/payment_dispute/1/accept"], ["POST", "https://apix.ebay.com/buy/order/v1/checkout_session/1/place_order"], ["POST", "https://api.ebay.com/post-order/v2/return/1/issue_refund"]],
  facebook: [["POST", "https://graph.facebook.com/v25.0/act_1/campaigns"], ["POST", "https://graph.facebook.com/v25.0/act_1/adsets"]],
};

describe("what a connected service declares as spending", () => {
  it.each(declared)("$name: $call", ({ name, own, method, host, path }) => {
    // Another host is the service's own, not a stranger's.
    if (host) expect(registrableDomain(host)).toBe(registrableDomain(own));
    const url = `https://${host ?? own}${fill(path)}`;
    expect(moneyWriteOf({ url, method: method ?? "POST", body: undefined })).toBe(name);
    expect(moneyWriteOf({ url, method: "GET", body: undefined })).toBeNull();
  });

  const sellers = BUILTIN_INTEGRATIONS.filter((d) => (d.moneyWrites ?? "none") !== "none");
  it.each(sellers.map((d) => [d.id, d] as const))("%s: the addresses its reference gives", (id, d) => {
    expect(DOCUMENTED[id]?.length).toBeGreaterThan(0);
    for (const [method, url] of DOCUMENTED[id]) expect(moneyWriteOf({ url, method, body: undefined }), url).toBe(d.name);
  });
});

/** One purchase at each service, on its own base address, as `path` and what is
 *  sent. Where the body decides, `free` is the same call with a body that
 *  spends nothing. */
const PAID: Record<string, Array<{ path: string; body: string; free?: string }>> = {
  shopify: [
    { path: "/graphql.json", body: JSON.stringify({ query: "mutation { refundCreate(input: {}) { refund { id } } }" }), free: JSON.stringify({ query: "{ shop { name } }" }) },
    { path: "/orders/1/refunds.json", body: '{"refund":{}}' },
  ],
  stripe: [{ path: "/refunds", body: "charge=ch_1" }],
  github: [
    { path: "/graphql", body: JSON.stringify({ query: "mutation { createSponsorship(input: {}) { clientMutationId } }" }), free: JSON.stringify({ query: "{ viewer { login } }" }) },
    { path: "/orgs/o/copilot/billing/selected_users", body: '{"selected_usernames":["a"]}' },
  ],
  vercel: [{ path: "/v1/registrar/domains/a.com/buy", body: '{"expectedPrice":12}' }],
  netlify: [{ path: "/accounts", body: '{"type_id":"pro"}' }],
  cloudflare: [{ path: "/accounts/a/registrar/registrations", body: '{"domain_name":"a.com"}' }],
  supabase: [{ path: "/projects/r/billing/addons", body: '{"addon_type":"compute_instance"}' }],
  twilio: [{ path: "/IncomingPhoneNumbers.json", body: "PhoneNumber=%2B15550100" }],
  sendgrid: [{ path: "/ips", body: '{"count":1}' }],
  ebay: [{ path: "/post-order/v2/return/1/issue_refund", body: "{}" }],
  facebook: [
    { path: "/120210", body: "status=ACTIVE", free: "status=PAUSED" },
    { path: "/120210/copies", body: "status_option=ACTIVE", free: "status_option=PAUSED" },
    { path: "/120210/adsets", body: '{"daily_budget":5000}', free: '{"name":"a"}' },
    { path: "/me/a/new/place", body: "lifetime_budget=1", free: "message=hi" },
    { path: "", body: JSON.stringify({ batch: [{ method: "POST", relative_url: "120210", body: "status=ACTIVE" }] }), free: JSON.stringify({ batch: [{ method: "POST", relative_url: "me/feed", body: "message=hi" }] }) },
    { path: "/act_1/campaigns", body: "name=a" },
  ],
};

describe("a purchase asks the same whether its body is in the call or in a file", () => {
  const sellers = BUILTIN_INTEGRATIONS.filter((d) => (d.moneyWrites ?? "none") !== "none");
  const cases = sellers.flatMap((d) => (PAID[d.id] ?? []).map((one) => ({ id: d.id, base: fill(d.baseUrl), ...one })));

  it("has an example of every service that sells, and a free one of each whose body decides", () => {
    for (const d of sellers) {
      expect(PAID[d.id]?.length, d.id).toBeGreaterThan(0);
      if (bodyDecides(fill(d.baseUrl))) expect(PAID[d.id].some(({ free }) => free), d.id).toBe(true);
    }
    expect(sellers.filter((d) => bodyDecides(fill(d.baseUrl))).map((d) => d.id).sort()).toEqual(["facebook", "github", "shopify"]);
  });

  it.each(cases)("$id: $path", ({ base, path, body, free }) => {
    // The API's present version, a later one, and none at all.
    const addresses = [`${base}${path}`, `${base}${path}`.replace(/\/v(\d+)(?=[./]|$)/, "/v9$1"), ...(free ? [`${base}${path}`.replace(/\/v[\d.]+(?=\/|$)/, "")] : [])];
    for (const url of addresses) {
      const asks = (args: Record<string, unknown>, file?: string) => paymentCallReason("http_request", { url, method: "POST", ...args }, () => file);
      expect(asks({ body }), url).not.toBeNull();
      expect(asks({ body_file: "b.txt" }, body), url).toBe(asks({ body }));
      expect(asks({ body_file: "gone.txt" }), url).not.toBeNull();
      if (free === undefined) continue;
      expect(asks({ body: free }), url).toBeNull();
      expect(asks({ body_file: "b.txt" }, free), url).toBeNull();
    }
  });
});

it("a pattern is one segment to a star, any number to two", () => {
  expect(pathMatches("/a/**/b", "/a/b")).toBe(true);
  expect(pathMatches("/a/**/b", "/a/x/y/b")).toBe(true);
  expect(pathMatches("/a/**/b", "/ab")).toBe(false);
  expect(pathMatches("/a/**", "/a")).toBe(false);
  expect(pathMatches("/a/act_*/b", "/a/act_1/2/b")).toBe(false);
});

it("a pattern fits every version of the API, and a name that looks like one still counts", () => {
  for (const path of ["/v3/ips", "/v4/ips", "/v3.1/ips", "/2027-01/ips", "/2027-01-31/ips", "/ips"]) expect(pathMatches("/v3/ips", path), path).toBe(true);
  expect(pathMatches("/orgs/*/seats", "/orgs/v1/seats")).toBe(true);
  expect(pathMatches("/v3/ips", "/video/ips")).toBe(false);
});

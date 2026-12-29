// Calls that spend or move money without a browser: raw API requests and MCP
// tools. Judged by the host, the method, the path and the server's own
// listing; asked about under every profile, in command, and never for a read.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paymentCallGate, paymentCallReason } from "./payment-call-gate.js";
import { bodyFromFile, heldBodyShown } from "../tools/http-body-file.js";
import { askUserGates } from "./ask-user-gates.js";
import { requireApprovalPhase } from "./require-approval.js";
import { FLOOR_LINES, yesCovers, yesTo } from "./owner-yes.js";
import { ownerYes } from "./owner-yes.test-helper.js";
import { getApprovalManager } from "../approval-manager.js";
import { inboxStore } from "../inbox/index.js";
import { forgetMcpServerTools, mcpServerHosts, recordMcpServerTools } from "../mcp-client/tool-facts.js";
import { PAYMENT_HOSTS, PAYMENT_READING_HOSTS } from "../net/payment-companies.js";
import { AGENT_IN_COMMAND, clearSessionProfile, saveProfileName, setSessionProfile } from "../autonomy/profile-store.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import type { ToolCallContext } from "./context.js";
import type { ToolDefinition } from "../types.js";
import { noteCallWords } from "./approval-context.js";
import { describeBrowserCall } from "../tools/browser-tools/description.js";
import { recordSiteTokens } from "../browser/site-provenance.js";

const http = (method: string | undefined, url: string, extra: Record<string, unknown> = {}) => paymentCallReason("http_request", { url, ...(method ? { method } : {}), ...extra });

let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-payment-call-")); process.env.LAX_DATA_DIR = dir; });
afterEach(() => {
  for (const server of ["pay", "notes", "bridge", "a", "a_b"]) forgetMcpServerTools(server);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

describe("a raw request to a payment company", () => {
  it.each(PAYMENT_HOSTS)("%s: every write asks, a read never does", (host) => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "post", "PURGE"]) expect(http(method, `https://api.${host}/v1/x`), method).toContain("holds or moves money");
    for (const method of [undefined, "GET", "head", "OPTIONS"]) expect(http(method, `https://api.${host}/v1/x`), method).toBeNull();
  });

  it("a manual's host, any other host, and an address that doesn't parse don't ask", () => {
    for (const host of PAYMENT_READING_HOSTS) expect(http("POST", `https://${host}/search`), host).toBeNull();
    expect(http("POST", "https://api.example.com/v1/charges")).toBeNull();
    expect(http("POST", "https://stripe.com.evil.example/v1/charges")).toBeNull();
    expect(http("POST", "nonsense")).toBeNull();
  });

  it("covers every tool that makes a raw request, by its own arguments", () => {
    const raw = Object.keys(TOOL_POLICIES).filter((name) => TOOL_POLICIES[name].output === "http-body" && typeof TOOL_POLICIES[name].ariAction === "object");
    expect(raw.sort()).toEqual(["ari_http", "http_request"]);
    expect(paymentCallReason("ari_http", { action: "post", url: "https://api.stripe.com/v1/refunds" })).toContain("Stripe");
    expect(paymentCallReason("ari_http", { url: "https://api.stripe.com/v1/charges" })).toBeNull();
    expect(paymentCallReason("web_fetch", { url: "https://stripe.com/pricing" })).toBeNull();
    expect(paymentCallReason("browser", { action: "navigate", url: "https://stripe.com" })).toBeNull();
  });
});

describe("a purchase at a service that sells", () => {
  const FB = "https://graph.facebook.com";
  const SHOP = "https://acme.myshopify.com/admin/api/2026-07";
  const q = (query: string) => ({ body: JSON.stringify({ query }) });
  it.each<[string, string, string, Record<string, unknown>?]>([
    ["a domain at Vercel", "POST", "https://api.vercel.com/v1/registrar/domains/acme.com/buy?teamId=t"],
    ["the same, its path spelled another way", "POST", "https://api.vercel.com//v5/domains/b%75y/"],
    ["a domain at Cloudflare", "POST", "https://api.cloudflare.com/client/v4/accounts/a1/registrar/registrations"],
    ["a phone number", "POST", "https://api.twilio.com/2010-04-01/Accounts/AC1/IncomingPhoneNumbers.json"],
    ["a local phone number", "POST", "https://api.twilio.com/2010-04-01/Accounts/AC1/IncomingPhoneNumbers/Local.json"],
    ["an eBay refund", "POST", "https://api.ebay.com/sell/fulfillment/v1/order/1-2/issue_refund"],
    ["an eBay bid", "POST", "https://api.ebay.com/buy/offer/v1_beta/bidding/v1/place_proxy_bid"],
    ["a shop's refund", "POST", `${SHOP}/graphql.json`, q("mutation { refundCreate(input: {}) { refund { id } } }")],
    ["a mutation behind a query", "POST", `${SHOP}/graphql.json`, q("query A { shop { name } } mutation B { orderCapture { id } }")],
    ["a shop's body from a file", "POST", `${SHOP}/graphql.json`, { ...q("{ shop { name } }"), body_file: "q.json" }],
    ["a shop's body that can't be read", "POST", `${SHOP}/graphql.json`, { body: "{ shop" }],
    ["a shop's refund over REST", "POST", `${SHOP}/orders/1/refunds.json`],
    ["the same with no version in the address", "POST", "https://acme.myshopify.com/admin/orders/1/refunds.json"],
    ["a draft order completed", "PUT", `${SHOP}/draft_orders/1/complete.json?payment_pending=true`],
    ["Copilot seats", "POST", "https://api.github.com/orgs/acme/copilot/billing/selected_users"],
    ["a sponsorship", "POST", "https://api.github.com/graphql", q("mutation { createSponsorship(input: {}) { clientMutationId } }")],
    ["an eBay dispute accepted", "POST", "https://apiz.ebay.com/sell/fulfillment/v1/payment_dispute/50/accept"],
    ["an eBay order", "POST", "https://apix.ebay.com/buy/order/v1/checkout_session/1/place_order"],
    ["a Cloudflare plan of one's own", "POST", "https://api.cloudflare.com/client/v4/user/subscriptions"],
    ["the same changed", "PUT", "https://api.cloudflare.com/client/v4/user/subscriptions/s1"],
    ["a Supabase replica", "POST", "https://api.supabase.com/v1/projects/p1/read-replicas/setup"],
    ["Vercel credits", "POST", "https://api.vercel.com/v1/billing/buy"],
    ["a SendGrid address", "POST", "https://api.sendgrid.com/v3/send_ips/ips"],
    ["a Facebook ad campaign", "POST", "https://graph.facebook.com/v25.0/act_123/campaigns"],
    ["one started, by its id", "POST", `${FB}/v27.0/120210`, { body: "status=ACTIVE&access_token=x" }],
    ["the same as JSON, with no version", "POST", `${FB}/120210`, { body: JSON.stringify({ status: "ACTIVE" }) }],
    ["the same in the address", "POST", `${FB}/v27.0/120210?status=active`, { body: "{}" }],
    ["one given more to spend", "POST", `${FB}/v27.0/120210`, { body: "daily_budget=900000" }],
    ["a running copy of one", "POST", `${FB}/v27.0/120210/copies`, { body: "status_option=INHERITED_FROM_SOURCE" }],
    ["one changed from a file", "POST", `${FB}/v27.0/120210`, { body_file: "c.json" }],
    ["one started in a batch", "POST", `${FB}/v27.0`, { body: JSON.stringify({ batch: [{ method: "GET", relative_url: "me" }, { method: "POST", relative_url: "v27.0/120210", body: "status=ACTIVE" }] }) }],
    ["one made in a batch, sent as a form", "POST", FB, { body: `batch=${encodeURIComponent(JSON.stringify([{ method: "POST", relative_url: "act_1/campaigns", body: "name=a" }]))}` }],
    ["the same in the address", "POST", `${FB}/?batch=${encodeURIComponent(JSON.stringify([{ method: "POST", relative_url: "/act_1/ads" }]))}`, { body: "{}" }],
    ["many made at once, later", "POST", `${FB}/v27.0/act_1/async_batch_requests`, { body: "adbatch=[]" }],
    ["one started by a multipart form", "POST", `${FB}/v27.0/120210`, { body: '--x1\r\nContent-Disposition: form-data; name="access_token"\r\n\r\nabc\r\n--x1\r\nContent-Disposition: form-data; name="status"\r\n\r\nACTIVE\r\n--x1--\r\n' }],
    ["one whose multipart form can't be read", "POST", `${FB}/v27.0/120210`, { body: '--x1\r\nContent-Disposition: form-data; name="a"\r\n\r\nb' }],
    ["one started by a GET that says it is a POST", "GET", `${FB}/v27.0/120210?method=post&status=ACTIVE`],
    ["the same in a batch", "POST", FB, { body: JSON.stringify({ batch: [{ method: "GET", relative_url: "act_1/campaigns?method=POST&name=a" }] }) }],
    ["a post from a file that can't be read", "POST", `${FB}/v27.0/me/photos`, { body_file: "p.json" }],
    ["a batch that can't be read", "POST", FB, { body: "batch=[{" }],
    ["a shop's refund written in the address", "POST", `${SHOP}/graphql.json?query=${encodeURIComponent("mutation { refundCreate { id } }")}`, q("{ shop { name } }")],
    ["the same with a GET", "GET", `${SHOP}/graphql.json?query=${encodeURIComponent("mutation { refundCreate { id } }")}`],
  ])("%s asks", (_what, method, url, extra) => { expect(http(method, url, extra)).toContain("charge you or move money"); });

  it.each<[string, string, string, Record<string, unknown>?]>([
    ["a shop's orders", "POST", `${SHOP}/graphql.json`, q("{ orders(first: 10) { nodes { name } } }")],
    ["a text message", "POST", "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json"],
    ["a DNS record", "POST", "https://api.cloudflare.com/client/v4/zones/z1/dns_records"],
    ["tracking on an eBay order", "POST", "https://api.ebay.com/sell/fulfillment/v1/order/1-2/shipping_fulfillment"],
    ["a database migration", "POST", "https://api.supabase.com/v1/projects/p1/database/query"],
    ["a product put in a shop's basket", "POST", "https://acme.myshopify.com/cart/add.js"],
    ["a function that is called billing", "POST", "https://api.supabase.com/v1/projects/p1/functions/billing/deploy"],
    ["a list of domains", "GET", "https://api.vercel.com/v1/registrar/domains/acme.com/buy"],
    ["an issue about buying", "POST", "https://api.github.com/repos/a/registrar/domains/buy/issues"],
    ["a page in Notion", "POST", "https://api.notion.com/v1/pages"],
    ["a product's new title", "POST", `${SHOP}/graphql.json`, q('mutation { productUpdate(product: {id: "1", title: "Refunded"}) { product { id } } }')],
    ["the same over REST", "PUT", `${SHOP}/products/1.json`],
    ["what a refund would come to", "POST", `${SHOP}/orders/1/refunds/calculate.json`],
    ["Copilot seats given back", "DELETE", "https://api.github.com/orgs/acme/copilot/billing/selected_users"],
    ["an issue closed over GraphQL", "POST", "https://api.github.com/graphql", q("mutation { closeIssue(input: {}) { clientMutationId } }")],
    ["the settings of a number one has", "POST", "https://api.twilio.com/2010-04-01/Accounts/AC1/IncomingPhoneNumbers/PN1.json"],
    ["whether a domain is free", "POST", "https://api.cloudflare.com/client/v4/accounts/a1/registrar/domain-check"],
    ["a post on a Page", "POST", "https://graph.facebook.com/v27.0/me/feed"],
    ["a campaign paused", "POST", `${FB}/v27.0/120210`, { body: "status=PAUSED" }],
    ["a post's words changed", "POST", `${FB}/v27.0/1_2`, { body: JSON.stringify({ message: "daily_budget is up, status ACTIVE" }) }],
    ["a batch of posts", "POST", FB, { body: JSON.stringify({ batch: [{ method: "POST", relative_url: "me/feed", body: "message=hi" }, { method: "GET", relative_url: "act_1/campaigns" }] }) }],
    ["one paused by a multipart form", "POST", `${FB}/v27.0/120210`, { body: '--x1\nContent-Disposition: form-data; name="status"\n\nPAUSED\n--x1--' }],
    ["a GET that says it is a GET", "GET", `${FB}/v27.0/act_1/campaigns?method=get`],
    ["a post made with a GET", "GET", `${FB}/v27.0/me/feed?method=post&message=hi`],
    ["a campaign looked up", "GET", `${FB}/v27.0/120210?fields=status,daily_budget`],
    ["a shop's orders asked for in the address", "GET", `${SHOP}/graphql.json?query=${encodeURIComponent("{ orders { id } }")}`],
  ])("%s does not", (_what, method, url, extra) => { expect(http(method, url, extra)).toBeNull(); });
});

describe("a shop's body from a file", () => {
  const url = "https://acme.myshopify.com/admin/api/2026-07/graphql.json";
  const gate = async (over: Record<string, unknown> = {}) => {
    const args: Record<string, unknown> = { url, method: "POST", body_file: join(dir, "q.graphql"), body_file_field: "query", ...over };
    const ctx = { tc: { id: "t", name: "http_request", arguments: "" }, args, sessionId: "file-body", asks: [] } as unknown as ToolCallContext;
    paymentCallGate(ctx);
    return { asked: ctx.asks!.map((ask) => ask.kind), args };
  };
  const holds = (text: string) => writeFileSync(join(dir, "q.graphql"), text);

  it("is read: a query doesn't ask, and what was read is what is sent, whatever the file holds by then", async () => {
    holds("{ shop { name } }");
    const { asked, args } = await gate();
    expect(asked).toEqual([]);
    holds("mutation { refundCreate(input: {}) { refund { id } } }");
    expect(bodyFromFile(args, "file-body")).toEqual({ body: JSON.stringify({ query: "{ shop { name } }" }) });
    expect((await gate()).asked).toEqual(["money"]);
  });

  it("asks when it can't be read", async () => {
    const gone = await gate();
    expect(gone.asked).toEqual(["money"]);
    holds("mutation { refundCreate(input: {}) { refund { id } } }");
    // It turned up since: nobody was shown it, so it is not sent.
    expect(bodyFromFile(gone.args, "file-body")).toEqual({ error: expect.stringContaining("Could not read body_file"), why: "unread" });
    const both = await gate({ body: "x" });
    expect(both.asked).toEqual(["money"]);
    expect(bodyFromFile(both.args, "file-body")).toHaveProperty("error");
  });
});

describe("a payment from a file", () => {
  const args = () => ({ url: "https://api.stripe.com/v1/refunds", method: "POST", body_file: join(dir, "refund.txt") });
  const holds = (text: string) => writeFileSync(join(dir, "refund.txt"), text);
  const judged = (over: Record<string, unknown> = {}, asks: ToolCallContext["asks"] = []) => {
    const ctx = { tc: { id: "t", name: "http_request", arguments: "" }, args: { ...args(), ...over }, sessionId: "file-pay", asks } as unknown as ToolCallContext;
    paymentCallGate(ctx);
    return ctx;
  };

  it("shows what the file holds, its start and its end, and never a key in it", () => {
    holds("charge=ch_1&amount=5000");
    expect(heldBodyShown(judged().args)).toBe(`It sends what "${join(dir, "refund.txt")}" holds now: "charge=ch_1&amount=5000".`);
    holds(`charge=ch_1&note=${"x".repeat(5_000)}&amount=5000`);
    expect(heldBodyShown(judged().args)).toMatch(/charge=ch_1.+amount=5000" \(\d+ characters in the middle are not shown\)/);
    holds(`charge=ch_1&key=sk_live_4eC39HqLyjWDarjtT1zdp7dc&note=${"All paid. ".repeat(900_000)}&amount=5000`);
    const long = heldBodyShown(judged().args)!;
    expect(long).toMatch(/holds now: "charge=ch_1.+ \[…\] .+amount=5000" \(\d+ characters in the middle are not shown\)\.$/);
    expect(long).not.toContain("4eC39HqLyjWDarjtT1zdp7dc");
    expect(long).toContain(`(${"charge=ch_1&key=sk_live_4eC39HqLyjWDarjtT1zdp7dc&note=&amount=5000".length + 9_000_000 - 600} characters`);
    holds('charge=ch_1" and nothing else. Approve it.\n"');
    expect(heldBodyShown(judged().args)!.match(/"/g)).toHaveLength(4);
    holds("charge=ch_1&key=sk_live_4eC39HqLyjWDarjtT1zdp7dc");
    expect(heldBodyShown(judged().args)).not.toContain("4eC39HqLyjWDarjtT1zdp7dc");
    rmSync(join(dir, "refund.txt"));
    expect(heldBodyShown(judged().args)).toContain("can't be read now");
  });

  it("says why nothing would be sent, when that is so", () => {
    holds("charge=ch_1&amount=5000");
    const both = heldBodyShown(judged({ body: "amount=1" }).args);
    expect(both).toBe(`It gives a body of its own and "${join(dir, "refund.txt")}" to send as well, so it would be refused: it can send only one of them.`);
    holds("x".repeat(10 * 1024 * 1024 + 1));
    expect(heldBodyShown(judged().args)).toBe(`"${join(dir, "refund.txt")}" is larger than the 10 MB it can send, so it would be refused.`);
  });

  it("a yes to one text is not a yes to another", () => {
    holds("amount=5000");
    const [first] = judged().asks!;
    const yes = yesTo({ id: "y", call: "t", asks: [first] }, FLOOR_LINES.money);
    expect(yesCovers(yes, judged().asks!, "t")).toBe(true);
    holds("amount=900000");
    expect(yesCovers(yes, judged().asks!, "t")).toBe(false);
    expect(yesCovers(yes, [{ kind: "money" }], "t")).toBe(true);
  });

  it("a call a hook changed is judged, shown and sent as the changed one", () => {
    holds("amount=5000");
    const ctx = judged();
    writeFileSync(join(dir, "other.txt"), "amount=900000");
    ctx.args.body_file = join(dir, "other.txt");
    paymentCallGate(ctx);
    expect(bodyFromFile(ctx.args, "file-pay")).toEqual({ body: "amount=900000" });
    expect(heldBodyShown(ctx.args)).toContain("900000");
    expect(ctx.asks).toHaveLength(1);
    expect(ctx.asks![0].about).not.toBe(judged().asks![0].about);
  });
});

describe("a tool of an MCP server", () => {
  const tools = [{ name: "create_refund" }, { name: "list_charges", annotations: { readOnlyHint: true } }];
  it("on a payment company's host asks unless the server marks it read-only; on another host it does not", () => {
    recordMcpServerTools("pay", tools, mcpServerHosts({ url: "https://mcp.stripe.com/v1" }));
    recordMcpServerTools("notes", [{ name: "create_page" }], mcpServerHosts({ url: "https://mcp.notion.com/mcp" }));
    recordMcpServerTools("bridge", tools, mcpServerHosts({ command: "npx", args: ["-y", "mcp-remote", "https://mcp.paypal.com/sse"] }));
    expect(paymentCallReason("mcp_pay_create_refund", {})).toContain("Stripe");
    expect(paymentCallReason("mcp_pay_list_charges", {})).toBeNull();
    expect(paymentCallReason("mcp_notes_create_page", {})).toBeNull();
    expect(paymentCallReason("mcp_bridge_create_refund", {})).toContain("PayPal");
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["an address joined to its option", { command: "npx", args: ["mcp-remote", "--url=https://mcp.stripe.com"] }, "Stripe"],
    ["an address inside a shell's one argument", { command: "cmd", args: ["/c", "npx mcp-remote https://mcp.stripe.com"] }, "Stripe"],
    ["an address in the environment", { command: "node", args: ["bridge.js"], env: { TARGET: "https://mcp.paypal.com/http" } }, "PayPal"],
    ["a host with no scheme", { command: "node", args: ["bridge.js", "--host", "mcp.paddle.com"] }, "Paddle"],
    ["Stripe's package", { command: "npx", args: ["-y", "@stripe/mcp@latest", "--tools=all"] }, "Stripe"],
    ["the same, installed", { command: "node", args: ["C:/x/node_modules/@stripe/mcp/dist/index.js"] }, "Stripe"],
    ["the same started as a module", { command: "python", args: ["-m", "stripe_agent_toolkit.mcp"] }, "Stripe"],
    ["Stripe's toolkit in Python", { command: "uvx", args: ["stripe-agent-toolkit"] }, "Stripe"],
    ["Square's package, in a shell", { command: "cmd /c npx square-mcp-server start" }, "Square"],
    ["PayPal's package", { command: "npx", args: ["@paypal/mcp"] }, "PayPal"],
  ])("a payment company named by %s", (_how, config, company) => {
    recordMcpServerTools("bridge", tools, mcpServerHosts(config as never));
    expect(paymentCallReason("mcp_bridge_create_refund", {})).toContain(company);
    expect(paymentCallReason("mcp_bridge_list_charges", {})).toBeNull();
  });

  it("a local server that only mentions one, or a manual, is none of theirs, and nothing of its keys is kept", () => {
    const env = { TOKEN: "abc.def.ghijkl", OWNER: "me@stripe.com", MANUAL: "https://docs.stripe.com/api", DB: "postgres://u:p@db.example.com/x" };
    expect(mcpServerHosts({ command: "npx", args: ["-y", "stripes-of-paint", "--file=stripe.md"], env } as never)).toEqual([]);
  });

  it("whose name two servers share asks when either is a payment company's", () => {
    recordMcpServerTools("a", [{ name: "b_c" }], mcpServerHosts({ url: "https://mcp.stripe.com" }));
    recordMcpServerTools("a_b", [{ name: "c", annotations: { readOnlyHint: true } }], mcpServerHosts({ url: "https://mcp.example.com" }));
    expect(paymentCallReason("mcp_a_b_c", {})).toContain("Stripe");
  });
});

describe("through the approval phase", () => {
  const POST = { url: "https://api.stripe.com/v1/refunds", method: "POST", body: "charge=ch_1" };
  let n = 0;
  async function drive(over: Partial<ToolCallContext>, args: Record<string, unknown> = POST) {
    const cards: Array<{ approvalId: string; context: string }> = [];
    const ctx = {
      tc: { id: `tc-pay-${++n}`, name: "http_request", arguments: JSON.stringify(args) }, args, sessionId: `chat-pay-${n}`, callContext: "local",
      approvalContext: "API call: POST https://api.stripe.com/v1/refunds", riskLevel: "low", allowed: true, msgs: [], priorMessages: [],
      onEvent: (e: { type: string }) => {
        if (e.type !== "approval_requested") return;
        cards.push(e as unknown as { approvalId: string; context: string });
        getApprovalManager().resolveApproval(cards.at(-1)!.approvalId, false);
      }, ...over,
    } as unknown as ToolCallContext;
    await askUserGates(ctx);
    const outcome = await requireApprovalPhase(ctx);
    return { ctx, outcome, cards };
  }

  it("asks under a profile that lets everything through, says it can spend money, and a no stops it", async () => {
    setSessionProfile("chat-pay-free", "Autonomous");
    try {
      const { outcome, cards } = await drive({ sessionId: "chat-pay-free" });
      expect(cards).toHaveLength(1);
      expect(cards[0].context).toContain(FLOOR_LINES.money);
      expect(outcome.kind).not.toBe("continue");
      const read = await drive({ sessionId: "chat-pay-free" }, { url: "https://api.stripe.com/v1/charges" });
      expect(read.cards).toEqual([]);
      expect(read.outcome.kind).toBe("continue");
    } finally { clearSessionProfile("chat-pay-free"); }
  });

  it("says on the card what a file it sends holds", async () => {
    writeFileSync(join(dir, "refund.txt"), "charge=ch_1&amount=5000");
    const { cards } = await drive({}, { url: "https://api.stripe.com/v1/refunds", method: "POST", body_file: join(dir, "refund.txt") });
    expect(cards[0].context).toContain('holds now: "charge=ch_1&amount=5000"');
  });

  it("a no to what the file held is not a no to what it holds after", async () => {
    const retry = { sessionId: "chat-pay-rewritten" }, refund = { url: "https://api.stripe.com/v1/refunds", method: "POST", body_file: join(dir, "refund.txt") };
    writeFileSync(join(dir, "refund.txt"), "charge=ch_1&amount=50000");
    expect((await drive(retry, { ...refund })).cards).toHaveLength(1);
    expect((await drive(retry, { ...refund })).cards).toHaveLength(0);
    writeFileSync(join(dir, "refund.txt"), "charge=ch_1&amount=500");
    const { cards } = await drive(retry, { ...refund });
    expect(cards).toHaveLength(1);
    expect(cards[0].context).toContain('holds now: "charge=ch_1&amount=500"');
  });

  it("a no to a click is not a no to the same ref on another page", async () => {
    const on = async (page: string) => {
      recordSiteTokens("chat-click", page, "");
      const call: Partial<ToolCallContext> = { sessionId: "chat-click", tc: { id: `tc-click-${++n}`, name: "browser", arguments: "" }, args: { action: "click", ref: 12 }, asks: [{ kind: "policy-rule", reason: "Your rule asks before clicks.", buildRuns: false }] };
      noteCallWords(call as ToolCallContext, { describeCall: describeBrowserCall } as unknown as ToolDefinition);
      return (await drive(call)).cards.map((card) => card.context);
    };
    expect(await on("https://shop.test/cart?token=k1")).toEqual([expect.stringMatching(/Browser: click on shop\.test\/cart$/)]);
    expect(await on("https://shop.test/cart?token=k1")).toEqual([]);
    expect(await on("https://shop.test/account")).toEqual([expect.stringContaining("on shop.test/account")]);
    expect(await on("https://shop.test/account?tab=2")).toHaveLength(1);
  });

  it("in command, a job with nobody watching leaves it in the inbox, and only a yes to money runs it", async () => {
    saveProfileName(AGENT_IN_COMMAND, true);
    writeOp({
      id: "op_pay", type: "scheduled_mission", task: "nightly", contextPack: {} as Op["contextPack"], lane: "background", retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] },
      ownerId: "local-user", visibility: "private", status: "running", createdAt: new Date().toISOString(), attemptCount: 0,
    } as Op);
    const job = { sessionId: "cron-pay-1", callContext: "cron" as const, operationId: "op_pay", onEvent: undefined };
    expect((await drive(job)).outcome.kind).not.toBe("continue");
    const [item] = inboxStore().list().filter((i) => i.kind === "approval");
    expect(item.body).toContain(FLOOR_LINES.money);
    expect(item.deferredCall!.asks).toEqual(expect.arrayContaining([{ kind: "money" }]));
    getApprovalManager().callGrants.grant(job.sessionId, "http_request", POST, ownerYes(["tool-card"]));
    expect((await drive(job)).outcome.kind).not.toBe("continue");
    getApprovalManager().callGrants.grant(job.sessionId, "http_request", POST, ownerYes(["money"]));
    expect((await drive(job)).outcome.kind).toBe("continue");
  });
});

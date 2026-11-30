// A sign-in through the agentxos relay, with eBay: the real loopback
// listener, the request the relay forwards (it reads the port from `state`
// and passes the query on untouched), and faked eBay servers. What is
// checked: the state is what the relay accepts, the redirect eBay is told is
// the RuName, and the code is traded with the keyset in a Basic header and
// no PKCE.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ url: string; method: string; body: string; authorization?: string }> = [];
const answers = new Map<string, Record<string, unknown>>();
vi.mock("../tools/web-egress.js", () => ({
  canonicalFetch: vi.fn(async (url: string, opts: { body?: string; method?: string; headers?: Record<string, string> }) => {
    calls.push({ url, method: opts.method ?? "GET", body: opts.body ?? "", authorization: opts.headers?.Authorization });
    const answer = [...answers].find(([prefix]) => url.startsWith(prefix))?.[1];
    return { status: answer ? 200 : 404, text: async () => JSON.stringify(answer ?? {}) };
  }),
}));

const { startSignIn, signInStatus, revokeSignIn } = await import("./oauth-signin.js");
const { ebayIntegration } = await import("./builtins/ebay.js");
const { SIGN_IN_RELAY } = await import("./signin-relay.js");

const ebay = { ...ebayIntegration, secretName: "EBAY_CLIENT_ID" };
const BASIC = `Basic ${Buffer.from("ebay-app:ebay-cert").toString("base64")}`;
// The relay's own rule (agentxos workers/signin-relay/src/relay.ts): it
// forwards only `<port>.<nonce>`, to that port on 127.0.0.1.
const RELAY_STATE = /^([0-9]{4,5})\.[A-Za-z0-9_-]{16,256}$/;

let vault: Map<string, string>;
const port = () => ({ get: (n: string) => vault.get(n), set: (n: string, v: string) => { vault.set(n, v); } });
const record = () => ({ setOAuthGrant: vi.fn(), markInstalled: vi.fn(() => true) });

beforeEach(() => {
  calls.length = 0;
  answers.clear();
  vault = new Map([["EBAY_CLIENT_ID", "ebay-app"], ["EBAY_CLIENT_SECRET", "ebay-cert"], ["EBAY_RUNAME", "Jane_D-JaneDoe-LAX-PRD-abc"]]);
});

async function finished(id: string) {
  for (let i = 0; i < 100; i++) {
    const state = signInStatus(id);
    if (state && state.status !== "waiting") return state;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("sign-in never finished");
}

/** What the relay does with the service's redirect: forward it to the port
 *  `state` names, query untouched. */
async function relay(query: string): Promise<Response> {
  const port = RELAY_STATE.exec(new URLSearchParams(query).get("state") ?? "")?.[1];
  if (!port) throw new Error("the relay would refuse this state");
  return fetch(`http://127.0.0.1:${port}/callback?${query}`);
}

describe("signing in through the relay", () => {
  it("is at the address every relayed app registers", () => {
    expect(SIGN_IN_RELAY).toBe("https://signin.agentxos.ai/callback");
  });

  it("sends eBay the RuName and a state the relay forwards, then trades the code with the keyset in a Basic header", async () => {
    answers.set("https://api.ebay.com/identity/v1/oauth2/token", { access_token: "v^1.1#user", refresh_token: "v^1.1#refresh", expires_in: 7200, refresh_token_expires_in: 47304000 });
    answers.set("https://apiz.ebay.com/commerce/identity/v1/user/", { userId: "x1", username: "jane_sells" });
    const rec = record();
    const started = await startSignIn(ebay, ["orders-manage"], port(), rec);
    if (!("authUrl" in started)) throw new Error(started.error);
    const url = new URL(started.authUrl);
    expect(url.origin + url.pathname).toBe("https://auth.ebay.com/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe("ebay-app");
    expect(url.searchParams.get("redirect_uri")).toBe("Jane_D-JaneDoe-LAX-PRD-abc");
    expect(url.searchParams.get("scope")!.split(" ")).toContain("https://api.ebay.com/oauth/api_scope/sell.fulfillment");
    expect(url.searchParams.has("code_challenge")).toBe(false);
    const state = url.searchParams.get("state")!;
    expect(state).toMatch(RELAY_STATE);

    // eBay sends the browser to the relay, which forwards it here.
    const page = await relay(`state=${encodeURIComponent(state)}&code=v%5E1.1%23code&expires_in=299`);
    expect(page.status).toBe(200);
    expect(await finished("ebay")).toEqual({ status: "done", account: "jane_sells" });

    const trade = calls[0];
    expect(trade.url).toBe("https://api.ebay.com/identity/v1/oauth2/token");
    expect(trade.authorization).toBe(BASIC);
    expect(Object.fromEntries(new URLSearchParams(trade.body))).toEqual({
      grant_type: "authorization_code", code: "v^1.1#code", redirect_uri: "Jane_D-JaneDoe-LAX-PRD-abc",
    });
    expect(calls[1].url).toBe("https://apiz.ebay.com/commerce/identity/v1/user/");
    expect(vault.get("EBAY_REFRESH_TOKEN")).toBe("v^1.1#refresh");
    expect(vault.get("EBAY_ACCESS_TOKEN")).toBe("v^1.1#user");
    expect(rec.setOAuthGrant).toHaveBeenCalledWith("ebay", "jane_sells", ["orders-manage"]);
  });

  it("refuses a forwarded redirect carrying another sign-in's nonce", async () => {
    const started = await startSignIn(ebay, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    const [listening] = new URL(started.authUrl).searchParams.get("state")!.split(".");
    const page = await relay(`state=${listening}.${"f".repeat(32)}&code=stolen`);
    expect(page.status).toBe(400);
    expect((await finished("ebay")).status).toBe("failed");
    expect(calls).toHaveLength(0);
  });

  it("asks for the RuName before eBay's sign-in can start", async () => {
    vault.delete("EBAY_RUNAME");
    expect(await startSignIn(ebay, [], port(), record())).toEqual({
      error: "Save your RuName (eBay Redirect URL name) in eBay's setup first: signing in needs it.",
    });
  });

  it("revokes eBay's sign-in with the keyset in a Basic header", async () => {
    vault.set("EBAY_REFRESH_TOKEN", "v^1.1#refresh");
    await revokeSignIn(ebay, port());
    expect(calls[0]).toMatchObject({ url: "https://api.ebay.com/identity/v1/oauth2/token/revoke", method: "POST", authorization: BASIC });
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ token: "v^1.1#refresh", token_type_hint: "refresh_token" });
  });
});

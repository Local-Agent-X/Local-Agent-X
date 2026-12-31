// Spotify's and eBay's tokens expire within hours, so LAX trades the app's
// client ID and secret for them and renews them before they are used.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";

type SentOptions = { body?: string; headers?: Record<string, string>; approvedSecretValues?: readonly string[] };
const calls: Array<{ url: string; body?: string; headers?: Record<string, string> }> = [];
let answer = { status: 200, body: JSON.stringify({ access_token: "t1", expires_in: 3600 }) };
const tokenServer = async (url: string, opts: SentOptions) => {
  calls.push({ url, body: opts.body, headers: opts.headers });
  return new Response(answer.body, { status: answer.status });
};
/** The real canonicalFetch, for the tests that send through the egress guard. */
let guarded: ((url: string, opts: SentOptions) => Promise<unknown>) | null = null;
/** What each request sent through the guard declared as approved. */
const declared: Array<readonly string[] | undefined> = [];
vi.mock("../tools/web-egress.js", () => ({
  canonicalFetch: vi.fn(async (url: string, opts: SentOptions) => {
    if (!guarded) return tokenServer(url, opts);
    declared.push(opts.approvedSecretValues);
    return guarded(url, opts);
  }),
}));
// The network under the real canonicalFetch: nothing here dials a host.
vi.mock("undici", async (importActual) => ({
  ...(await importActual<typeof import("undici")>()),
  fetch: async (url: unknown, opts: SentOptions) => tokenServer(String(url), opts),
}));
// The server's registry, holding each site integration's address value.
const sites = new Map<string, string>();
vi.mock("./registry.js", async () => {
  const { BUILTIN_INTEGRATIONS } = await import("./builtins/index.js");
  return {
    activeIntegrationRegistry: () => ({
      get: (id: string) => {
        const d = BUILTIN_INTEGRATIONS.find((x) => x.id === id);
        return d ? { ...d, secretName: d.credentials[0].name, siteValue: sites.get(id) } : undefined;
      },
    }),
  };
});

type AppTokens = typeof import("./app-tokens.js");
let tokens: AppTokens;
let vault: Map<string, string>;
const port = () => ({ get: (n: string) => vault.get(n), set: (n: string, v: string) => { vault.set(n, v); } });

beforeEach(async () => {
  vi.resetModules();
  tokens = await import("./app-tokens.js");
  calls.length = 0;
  answer = { status: 200, body: JSON.stringify({ access_token: "t1", expires_in: 3600 }) };
  vault = new Map([["SPOTIFY_CLIENT_ID", "cid"], ["SPOTIFY_CLIENT_SECRET", "cs"]]);
});
afterEach(() => vi.useRealTimers());

describe("freshenAppTokens", () => {
  it("gets a token once, then reuses it until a minute before it expires", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-29T12:00:00Z") });
    expect(await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port())).toEqual([]);
    expect(await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port())).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(vault.get("SPOTIFY_ACCESS_TOKEN")).toBe("t1");

    answer = { status: 200, body: JSON.stringify({ access_token: "t2", expires_in: 3600 }) };
    vi.setSystemTime(new Date("2026-11-29T12:59:30Z"));
    await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port());
    expect(calls).toHaveLength(2);
    expect(vault.get("SPOTIFY_ACCESS_TOKEN")).toBe("t2");
  });

  it("gets a new token when the vault lost the one it still counted as fresh", async () => {
    await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port());
    vault.delete("SPOTIFY_ACCESS_TOKEN");
    await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port());
    expect(calls).toHaveLength(2);
    expect(vault.get("SPOTIFY_ACCESS_TOKEN")).toBe("t1");
  });

  it("shares one exchange between calls made at the same time", async () => {
    await Promise.all([tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port()), tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port())]);
    expect(calls).toHaveLength(1);
  });

  it("leaves every other secret alone", async () => {
    expect(await tokens.freshenAppTokens(["GITHUB_TOKEN", "SPOTIFY_CLIENT_SECRET"], port())).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("says what is missing, and calls nobody, without a client secret", async () => {
    vault.delete("SPOTIFY_CLIENT_SECRET");
    expect(await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port())).toEqual(["Spotify needs its client ID and client secret saved first."]);
    expect(calls).toHaveLength(0);
  });

  it("reports a refused exchange and tries again on the next call", async () => {
    answer = { status: 400, body: JSON.stringify({ error: "invalid_client" }) };
    expect(await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port())).toEqual(["Spotify refused the client ID and secret (HTTP 400: invalid_client)."]);
    expect(vault.has("SPOTIFY_ACCESS_TOKEN")).toBe(false);
    answer = { status: 200, body: JSON.stringify({ access_token: "t3", expires_in: 3600 }) };
    expect(await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port())).toEqual([]);
    expect(calls).toHaveLength(2);
  });
});

// Shopify takes the client ID and secret in the form body, at the store's own
// address; Jira and Twilio sign in with HTTP Basic, which a {{NAME}}
// placeholder cannot compute, so LAX keeps the encoded pair.
describe("the other kept values", () => {
  beforeEach(() => sites.clear());

  it("trades Shopify's client ID and secret at the store's address, in the form body", async () => {
    sites.set("shopify", "yourstore");
    vault = new Map([["SHOPIFY_CLIENT_ID", "cid"], ["SHOPIFY_CLIENT_SECRET", "cs"]]);
    answer = { status: 200, body: JSON.stringify({ access_token: "shpat", scope: "read_orders", expires_in: 86399 }) };

    expect(await tokens.freshenAppTokens(["SHOPIFY_ACCESS_TOKEN"], port())).toEqual([]);
    expect(calls[0].url).toBe("https://yourstore.myshopify.com/admin/oauth/access_token");
    expect(calls[0].body).toBe("grant_type=client_credentials&client_id=cid&client_secret=cs");
    expect(calls[0].headers?.Authorization).toBeUndefined();
    expect(vault.get("SHOPIFY_ACCESS_TOKEN")).toBe("shpat");
  });

  it("asks for the store's address before trading anything", async () => {
    vault = new Map([["SHOPIFY_CLIENT_ID", "cid"], ["SHOPIFY_CLIENT_SECRET", "cs"]]);
    expect(await tokens.freshenAppTokens(["SHOPIFY_ACCESS_TOKEN"], port())).toEqual(["Shopify needs its address saved first: set it up again in Settings."]);
    expect(calls).toHaveLength(0);
  });

  it("keeps Jira's Basic pair encoded, and re-encodes it when the token changes", async () => {
    vault = new Map([["ATLASSIAN_EMAIL", "me@example.com"], ["ATLASSIAN_API_TOKEN", "tok1"]]);
    await tokens.freshenAppTokens(["ATLASSIAN_BASIC_AUTH"], port());
    expect(vault.get("ATLASSIAN_BASIC_AUTH")).toBe(Buffer.from("me@example.com:tok1").toString("base64"));
    vault.set("ATLASSIAN_API_TOKEN", "tok2");
    await tokens.freshenAppTokens(["ATLASSIAN_BASIC_AUTH"], port());
    expect(vault.get("ATLASSIAN_BASIC_AUTH")).toBe(Buffer.from("me@example.com:tok2").toString("base64"));
    expect(calls).toHaveLength(0);
  });

  it("encodes Twilio's pair with the Account SID from its address, not the vault", async () => {
    const sid = `AC${"1".repeat(32)}`;
    sites.set("twilio", sid);
    vault = new Map([["TWILIO_AUTH_TOKEN", "auth"]]);
    expect(await tokens.freshenAppTokens(["TWILIO_BASIC_AUTH"], port())).toEqual([]);
    expect(vault.get("TWILIO_BASIC_AUTH")).toBe(Buffer.from(`${sid}:auth`).toString("base64"));
  });
});

// Google's access token lasts an hour; LAX renews it from the refresh token
// the sign-in kept, through the app the user signed in with.
describe("a signed-in user's token", () => {
  beforeEach(() => {
    vault = new Map([["GOOGLE_REFRESH_TOKEN", "1//r"], ["GOOGLE_OAUTH_CLIENT_ID", "own-id"], ["GOOGLE_OAUTH_CLIENT_SECRET", "own-secret"]]);
  });

  it("renews from the refresh token through the user's own app", async () => {
    answer = { status: 200, body: JSON.stringify({ access_token: "ya29.new", expires_in: 3599 }) };
    expect(await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port())).toEqual([]);
    expect(calls[0].url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({
      grant_type: "refresh_token", refresh_token: "1//r", client_id: "own-id", client_secret: "own-secret",
    });
    expect(vault.get("GOOGLE_ACCESS_TOKEN")).toBe("ya29.new");
  });

  it("keeps the new refresh token a renewal hands back, since the old one is retired", async () => {
    answer = { status: 200, body: JSON.stringify({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }) };
    await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port());
    expect(vault.get("GOOGLE_REFRESH_TOKEN")).toBe("r2");
    vault.delete("GOOGLE_ACCESS_TOKEN");
    await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port());
    expect(new URLSearchParams(calls[1].body).get("refresh_token")).toBe("r2");
  });

  it("says to sign in again when Google has revoked or expired the sign-in", async () => {
    answer = { status: 400, body: JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }) };
    expect(await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port())).toEqual(["Google signed LAX out (the sign-in expired or was revoked). Sign in again in Settings."]);
  });

  it("asks for a sign-in when there is none to renew", async () => {
    vault.delete("GOOGLE_REFRESH_TOKEN");
    expect(await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port())).toEqual(["Not signed in to Google: sign in again in Settings."]);
    expect(calls).toHaveLength(0);
  });
});

// The egress guard refuses a request carrying a stored secret's value that the
// call did not declare. These renewals go through the real one (canonicalFetch
// and net/egress-send.ts) with the values in a real vault, which is what tells
// the guard they are secrets; only undici's fetch under it is a stand-in.
describe("a sign-in's renewal through the real egress guard", () => {
  const OTHER = "sk_other_Zr8Lw3Vn6Tq1Hc5";
  const GOOGLE = { refresh: "gr-Refresh_7Hq2Vx9Lm4Tz", id: "123456789012-madeupapp.apps.googleusercontent.com", secret: "gs-Secret_3Kd8Wn5Rb1Yc" };
  const EBAY = { refresh: "er-Refresh_6Pf1Js8Gu3Xe", id: "MadeUp-LaxTest-PRD-4a7c", secret: "es-Secret_9Mt4Cz7Qa2Bo" };
  let dir: string;
  let store: InstanceType<typeof import("../secrets.js").SecretsStore>;

  beforeEach(async () => {
    const { SecretsStore } = await import("../secrets.js");
    const { canonicalFetch } = await vi.importActual<typeof import("../tools/web-egress.js")>("../tools/web-egress.js");
    guarded = canonicalFetch;
    declared.length = 0;
    dir = mkdtempSync(join(tmpdir(), "lax-app-token-guard-"));
    store = new SecretsStore(dir);
    store.set("UNRELATED_API_KEY", OTHER);
    store.set("GOOGLE_REFRESH_TOKEN", GOOGLE.refresh);
    store.set("GOOGLE_OAUTH_CLIENT_ID", GOOGLE.id);
    store.set("GOOGLE_OAUTH_CLIENT_SECRET", GOOGLE.secret);
    store.set("EBAY_REFRESH_TOKEN", EBAY.refresh);
    store.set("EBAY_CLIENT_ID", EBAY.id);
    store.set("EBAY_CLIENT_SECRET", EBAY.secret);
  });
  afterEach(() => {
    guarded = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it("goes through and keeps the new token, declaring the refresh token and the client secret in the form, nothing else", async () => {
    answer = { status: 200, body: JSON.stringify({ access_token: "google-renewed", expires_in: 3599 }) };
    expect(await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], store)).toEqual([]);
    expect(store.get("GOOGLE_ACCESS_TOKEN")).toBe("google-renewed");
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({
      grant_type: "refresh_token", refresh_token: GOOGLE.refresh, client_id: GOOGLE.id, client_secret: GOOGLE.secret,
    });
    expect(declared).toEqual([[GOOGLE.refresh, GOOGLE.secret]]);
  });

  // Google's own refresh tokens hold slashes, which a form sends as %2F.
  it("goes through when the declared values are escaped on the wire", async () => {
    const refresh = "1//0gMadeUp_7Hq2Vx9Lm4Tz-Kd8Wn5Rb1Yc+Pf1J=";
    const secret = "gs Secret/3Kd8Wn5Rb1Yc~(x)*Tq1Hc5";
    store.set("GOOGLE_REFRESH_TOKEN", refresh);
    store.set("GOOGLE_OAUTH_CLIENT_SECRET", secret);
    answer = { status: 200, body: JSON.stringify({ access_token: "google-renewed", expires_in: 3599 }) };
    expect(await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], store)).toEqual([]);
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toMatchObject({ refresh_token: refresh, client_secret: secret });
  });

  it("is refused when an undeclared secret is escaped on the wire", async () => {
    store.set("UNRELATED_API_KEY", "sk//other_Zr8Lw3Vn6Tq1Hc5/9Mt4");
    const { postTokenForm } = await import("./token-request.js");
    const got = await postTokenForm("https://oauth2.googleapis.com/token", {
      grant_type: "refresh_token", refresh_token: GOOGLE.refresh, client_secret: "sk//other_Zr8Lw3Vn6Tq1Hc5/9Mt4",
    }, { approved: [GOOGLE.refresh] });
    expect(got).toMatchObject({ ok: false, said: expect.stringContaining("carries a stored secret's value") });
    expect(calls).toHaveLength(0);
  });

  // The guard judges the URL and the body, not headers, so a secret in the
  // Basic header needs no declaration.
  it("goes through with the client secret in a Basic header (eBay), declaring the refresh token alone", async () => {
    answer = { status: 200, body: JSON.stringify({ access_token: "ebay-renewed", expires_in: 7200 }) };
    expect(await tokens.freshenAppTokens(["EBAY_ACCESS_TOKEN"], store)).toEqual([]);
    expect(store.get("EBAY_ACCESS_TOKEN")).toBe("ebay-renewed");
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ grant_type: "refresh_token", refresh_token: EBAY.refresh });
    expect(calls[0].headers?.Authorization).toBe(`Basic ${Buffer.from(`${EBAY.id}:${EBAY.secret}`).toString("base64")}`);
    expect(declared).toEqual([[EBAY.refresh]]);
  });

  it("is refused, with nothing sent, when the form carries another stored secret it did not declare", async () => {
    const { postTokenForm } = await import("./token-request.js");
    const got = await postTokenForm("https://oauth2.googleapis.com/token", {
      grant_type: "refresh_token", refresh_token: GOOGLE.refresh, client_secret: OTHER,
    }, { approved: [GOOGLE.refresh] });
    expect(got).toMatchObject({ ok: false, error: "unreachable", said: expect.stringContaining("carries a stored secret's value that this call was not approved to send") });
    expect(calls).toHaveLength(0);
  });
});

// Spotify and X send something before a sign-in, kept under the sign-in's own
// token name, and the sign-in's token once there is one.
describe("before and after a sign-in", () => {
  it("trades Spotify's app ID and secret for an app token until the user signs in", async () => {
    vault = new Map([["SPOTIFY_CLIENT_ID", "cid"], ["SPOTIFY_CLIENT_SECRET", "cs"]]);
    await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port());
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ grant_type: "client_credentials" });
    expect(calls[0].headers?.Authorization).toBe(`Basic ${Buffer.from("cid:cs").toString("base64")}`);
  });

  it("renews a Spotify sign-in with the app's ID alone (PKCE), even with its secret saved", async () => {
    vault = new Map([["SPOTIFY_CLIENT_ID", "cid"], ["SPOTIFY_CLIENT_SECRET", "cs"], ["SPOTIFY_REFRESH_TOKEN", "r1"]]);
    answer = { status: 200, body: JSON.stringify({ access_token: "user-token", refresh_token: "r2", expires_in: 3600 }) };
    await tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port());
    expect(calls[0].url).toBe("https://accounts.spotify.com/api/token");
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ grant_type: "refresh_token", refresh_token: "r1", client_id: "cid" });
    expect(calls[0].headers?.Authorization).toBeUndefined();
    expect(vault.get("SPOTIFY_ACCESS_TOKEN")).toBe("user-token");
    expect(vault.get("SPOTIFY_REFRESH_TOKEN")).toBe("r2");
  });

  it("sends X's pasted token until a sign-in, following it when it changes, without calling X", async () => {
    vault = new Map([["TWITTER_BEARER_TOKEN", "bearer-1"]]);
    expect(await tokens.freshenAppTokens(["TWITTER_ACCESS_TOKEN"], port())).toEqual([]);
    expect(vault.get("TWITTER_ACCESS_TOKEN")).toBe("bearer-1");
    vault.set("TWITTER_BEARER_TOKEN", "bearer-2");
    await tokens.freshenAppTokens(["TWITTER_ACCESS_TOKEN"], port());
    expect(vault.get("TWITTER_ACCESS_TOKEN")).toBe("bearer-2");
    expect(calls).toHaveLength(0);
  });

  it("says what X needs with neither a sign-in nor a pasted token", async () => {
    vault = new Map();
    expect(await tokens.freshenAppTokens(["TWITTER_ACCESS_TOKEN"], port())).toEqual(["X needs you to sign in, or to save TWITTER_BEARER_TOKEN for what works without signing in."]);
  });

  it("renews an X sign-in through the user's Native App, whose ID is all it sends", async () => {
    vault = new Map([["TWITTER_BEARER_TOKEN", "bearer"], ["TWITTER_OAUTH_CLIENT_ID", "x-app"], ["TWITTER_REFRESH_TOKEN", "xr1"]]);
    answer = { status: 200, body: JSON.stringify({ access_token: "x-user", expires_in: 7200 }) };
    await tokens.freshenAppTokens(["TWITTER_ACCESS_TOKEN"], port());
    expect(calls[0].url).toBe("https://api.x.com/2/oauth2/token");
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ grant_type: "refresh_token", refresh_token: "xr1", client_id: "x-app" });
    expect(vault.get("TWITTER_ACCESS_TOKEN")).toBe("x-user");
  });
});

// A kept token is only as good as the credentials it was traded for: one
// changed in Secrets is tried at once, not when the old token runs out. Every
// built-in that keeps a token is walked, so a new one is covered as it lands.
describe("a kept token follows the credentials it was made from", () => {
  /** Each kept token, signed in and not, with the vault entries its exchange sends. */
  const exchanges = BUILTIN_INTEGRATIONS.flatMap((d) => {
    const auth = d.auth;
    if (auth?.type === "client_credentials") return [{ label: d.id, id: d.id, token: auth.accessToken, sends: [auth.clientId, auth.clientSecret] }];
    if (auth?.type !== "oauth") return [];
    const app = auth.lasting ? [] : [auth.clientId, ...(auth.clientSecret ? [auth.clientSecret] : [])];
    const before = auth.withoutSignIn;
    return [
      // A Page token is kept as it is: nothing is exchanged to renew it.
      ...(auth.lasting === "facebook-page" ? [] : [{ label: `${d.id}, signed in`, id: d.id, token: auth.accessToken, sends: [auth.refreshToken, ...app] }]),
      ...(before?.type === "client_credentials" ? [{ label: `${d.id}, not signed in`, id: d.id, token: auth.accessToken, sends: [auth.clientId, before.clientSecret] }] : []),
    ];
  });

  const holding = (names: string[]) => new Map(names.map((n) => [n, `${n}-1`]));

  beforeEach(() => {
    sites.clear();
    sites.set("shopify", "yourstore");
  });

  it("covers the built-ins that trade for a token", () => {
    expect(exchanges.map((e) => e.label)).toEqual(expect.arrayContaining([
      "shopify", "spotify, signed in", "spotify, not signed in", "ebay, signed in", "ebay, not signed in", "instagram, signed in", "twitter, signed in",
    ]));
  });

  for (const { label, token, sends } of exchanges) {
    it(`${label}: unchanged credentials exchange once`, async () => {
      vault = holding(sends);
      expect(await tokens.freshenAppTokens([token], port())).toEqual([]);
      expect(await tokens.freshenAppTokens([token], port())).toEqual([]);
      expect(calls).toHaveLength(1);
    });

    for (const changed of sends) {
      it(`${label}: a changed ${changed} exchanges again, and a refusal is said at once`, async () => {
        vault = holding(sends);
        await tokens.freshenAppTokens([token], port());
        vault.set(changed, "wrong");
        answer = { status: 400, body: JSON.stringify({ error: "invalid_grant" }) };
        expect(await tokens.freshenAppTokens([token], port())).toHaveLength(1);
        expect(calls).toHaveLength(2);
        // Still refused on the next call: the old token never counts as fresh for it.
        expect(await tokens.freshenAppTokens([token], port())).toHaveLength(1);
        expect(calls).toHaveLength(3);
      });
    }
  }

  it("does not exchange again because a renewal replaced the refresh token itself", async () => {
    vault = holding(["GOOGLE_REFRESH_TOKEN", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"]);
    answer = { status: 200, body: JSON.stringify({ access_token: "a", refresh_token: "r2", expires_in: 3600 }) };
    await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port());
    await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port());
    expect(vault.get("GOOGLE_REFRESH_TOKEN")).toBe("r2");
    expect(calls).toHaveLength(1);
  });

  it("counts a token a sign-in just kept as fresh, until its refresh token is gone", async () => {
    vault = holding(["GOOGLE_REFRESH_TOKEN", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"]);
    tokens.keepAppToken("GOOGLE_ACCESS_TOKEN", "from-sign-in", 3_600_000, "Google", port());
    expect(await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port())).toEqual([]);
    expect(calls).toHaveLength(0);
    vault.delete("GOOGLE_REFRESH_TOKEN");
    expect(await tokens.freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port())).toEqual(["Not signed in to Google: sign in again in Settings."]);
  });

  it("tries a secret changed while an exchange was running, instead of sharing that one", async () => {
    const first = tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port());
    vault.set("SPOTIFY_CLIENT_SECRET", "cs2");
    await Promise.all([first, tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port()), tokens.freshenAppTokens(["SPOTIFY_ACCESS_TOKEN"], port())]);
    expect(calls.map((c) => c.headers?.Authorization)).toEqual(["cid:cs", "cid:cs2"].map((pair) => `Basic ${Buffer.from(pair).toString("base64")}`));
  });
});

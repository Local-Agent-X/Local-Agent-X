// Spotify's and eBay's tokens expire within hours, so LAX trades the app's
// client ID and secret for them and renews them before they are used.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ url: string; body?: string; headers?: Record<string, string> }> = [];
let answer = { status: 200, body: JSON.stringify({ access_token: "t1", expires_in: 3600 }) };
vi.mock("../tools/web-egress.js", () => ({
  canonicalFetch: vi.fn(async (url: string, opts: { body?: string; headers?: Record<string, string> }) => {
    calls.push({ url, body: opts.body, headers: opts.headers });
    return { status: answer.status, text: async () => answer.body };
  }),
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

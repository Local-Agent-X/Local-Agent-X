// Spotify's and eBay's tokens expire within hours, so LAX trades the app's
// client ID and secret for them and renews them before they are used.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ url: string; body?: string }> = [];
let answer = { status: 200, body: JSON.stringify({ access_token: "t1", expires_in: 3600 }) };
vi.mock("../tools/web-egress.js", () => ({
  canonicalFetch: vi.fn(async (url: string, opts: { body?: string }) => {
    calls.push({ url, body: opts.body });
    return { status: answer.status, text: async () => answer.body };
  }),
}));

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

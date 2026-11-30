// Every HTTP built-in says where its credential goes and which read proves it
// works. Before this, Test guessed both: the first GET endpoint with its
// {placeholders} blanked out (X, Instagram and Notion called addresses that
// don't exist; Spotify and eBay searched for nothing), and Bearer for every
// token (Discord takes `Bot`).
import { describe, it, expect } from "vitest";
import { BUILTIN_INTEGRATIONS } from "./index.js";
import { normalizeTransport } from "../types.js";

const http = BUILTIN_INTEGRATIONS.filter((d) => normalizeTransport(d.transport) === "http");

describe("every HTTP built-in", () => {
  it.each(http.map((d) => [d.id, d] as const))("%s declares where its credential goes and a check that needs nothing else", (_id, d) => {
    expect(d.auth).toBeDefined();
    expect(d.check).toBeDefined();
    expect(d.check!.path).toMatch(/^\//);
    expect(d.check!.path).not.toContain("{");
    const own = d.credentials.map((c) => c.name);
    if (d.auth!.type === "header") {
      const named = [...d.auth!.value.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
      expect(named.length).toBeGreaterThan(0);
      for (const name of named) expect(own).toContain(name);
    } else {
      expect(own).toEqual(expect.arrayContaining([d.auth!.clientId, d.auth!.clientSecret]));
      expect(own).not.toContain(d.auth!.accessToken);
      expect(d.auth!.tokenUrl).toMatch(/^https:\/\//);
    }
    // The credential goes only where `auth` says: no other header names one.
    for (const value of Object.values(d.headers ?? {})) expect(value).not.toMatch(/\{\{/);
  });

  it("checks an address each service really answers on", () => {
    const urls = Object.fromEntries(http.map((d) => [d.id, d.baseUrl + d.check!.path + (d.check!.query ? `?${d.check!.query}` : "")]));
    expect(urls).toEqual({
      google: "https://www.googleapis.com/youtube/v3/search?part=snippet&q=test&maxResults=1",
      github: "https://api.github.com/user",
      slack: "https://slack.com/api/auth.test",
      discord: "https://discord.com/api/v10/users/@me",
      twitter: "https://api.x.com/2/users/by/username/XDevelopers",
      facebook: "https://graph.facebook.com/v21.0/me",
      instagram: "https://graph.facebook.com/v21.0/me",
      spotify: "https://api.spotify.com/v1/search?q=test&type=track&limit=1",
      ebay: "https://api.ebay.com/buy/browse/v1/item_summary/search?q=test&limit=1",
      notion: "https://api.notion.com/v1/users/me",
    });
  });

  it("marks what a pasted token cannot do: sign-in only services, and user-only endpoints", () => {
    expect(http.filter((d) => d.needsSignIn).map((d) => d.id).sort()).toEqual(["facebook", "instagram"]);
    const userOnly = (id: string) => http.find((d) => d.id === id)!.endpoints.filter((e) => e.authScope === "user").map((e) => e.path);
    expect(userOnly("twitter")).toEqual(["/tweets", "/users/me"]);
    expect(userOnly("slack")).toEqual(["/users.profile.set"]);
    expect(userOnly("ebay")).toEqual(["/sell/fulfillment/v1/order", "/sell/inventory/v1/inventory_item"]);
    expect(userOnly("spotify")).toHaveLength(4);
  });
});

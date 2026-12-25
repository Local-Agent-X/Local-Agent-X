// A built-in's required headers reach every request to its API: the agent's
// http_request and Settings' Test start from the same set. Discord answered
// the agent's browser user agent with 403 code 40333 while Test said connected.
import { describe, expect, it, vi } from "vitest";

const sent: Array<{ url: string; headers: Record<string, string> }> = [];
vi.mock("../tools/web-egress.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/web-egress.js")>()),
  canonicalFetch: vi.fn(async (url: string, opts: { headers: Record<string, string> }) => {
    sent.push({ url, headers: opts.headers });
    return new Response(JSON.stringify({ id: "1" }), { status: 200 });
  }),
}));

import { declaredHeadersFor } from "./declared-headers.js";
import { outboundStartingHeaders, startingHeaders } from "../tools/http-request-transport.js";
import { checkConnection } from "./connection-check.js";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import { BROWSER_USER_AGENT } from "../tools/web-egress.js";
import type { IntegrationConfig } from "./types.js";

const DISCORD_UA = /^DiscordBot \(https:\/\/\S+, [\d.]+\)$/;

describe("declared headers", () => {
  it("Discord's API gets the DiscordBot user agent, not the browser one", () => {
    expect(declaredHeadersFor("https://discord.com/api/v10/channels/1/messages")["User-Agent"]).toMatch(DISCORD_UA);
    expect(outboundStartingHeaders("https://discord.com/api/v10/guilds/1/channels")["User-Agent"]).toMatch(DISCORD_UA);
  });

  it("another host keeps the browser user agent and gets no integration's headers", () => {
    expect(outboundStartingHeaders("https://example.com/x")).toEqual({ "User-Agent": BROWSER_USER_AGENT });
    // A prefix that only looks like a base URL is not that API.
    expect(declaredHeadersFor("https://discord.com/api/v10evil/x")).toEqual({});
  });

  it("never carries a credential header", () => {
    for (const integration of BUILTIN_INTEGRATIONS) {
      if (!integration.baseUrl || integration.baseUrl.includes("{")) continue;
      const headers = declaredHeadersFor(`${integration.baseUrl}/x`);
      expect(Object.values(headers).join(" "), integration.id).not.toMatch(/\{\{/);
    }
  });

  it("the agent's http_request starts with them, and its own header still wins", async () => {
    const plain = await startingHeaders("https://discord.com/api/v10/users/@me", {});
    expect(plain.headers["User-Agent"]).toMatch(DISCORD_UA);
    const own = await startingHeaders("https://discord.com/api/v10/users/@me", { "User-Agent": "mine" });
    expect(own.modelHeaders).toContainEqual(["User-Agent", "mine"]);
  });

  it("Settings' Test sends what the agent sends", async () => {
    const discord = BUILTIN_INTEGRATIONS.find((i) => i.id === "discord")!;
    const config = { ...discord, secretName: "DISCORD_BOT_TOKEN" } as IntegrationConfig;
    sent.length = 0;
    const result = await checkConnection(config, { get: () => "tok", set: () => {}, destinationDecision: () => "ask" });
    expect(result.ok).toBe(true);
    expect(sent[0].headers["User-Agent"]).toMatch(DISCORD_UA);
    expect(sent[0].headers.Authorization).toBe("Bot tok");

    const github = BUILTIN_INTEGRATIONS.find((i) => i.id === "github")!;
    sent.length = 0;
    await checkConnection({ ...github, secretName: github.credentials[0].name } as IntegrationConfig, { get: () => "t", set: () => {}, destinationDecision: () => "ask" });
    expect(sent[0].headers["User-Agent"]).toBe(BROWSER_USER_AGENT);
  });
});

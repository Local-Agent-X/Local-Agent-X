// What Settings needs to get a user to their Discord bot: Discord only lets a
// user DM a bot they share a server with, so the panel shows the invite link
// and says when the bot is in no server yet. A friend's setup stalled here:
// the panel named the bot and nothing else (2026-12-15).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiscordBridge, discordInviteUrl } from "./bridge.js";
import type { GatewaySocket } from "./gateway.js";

class FakeSocket implements GatewaySocket {
  private handlers: Record<string, ((arg: any) => void)[]> = {};
  on(event: string, listener: (arg: any) => void): this { (this.handlers[event] ??= []).push(listener); return this; }
  send(): void {}
  close(): void {}
  frame(op: number, d: unknown, t?: string): void { for (const h of this.handlers.message ?? []) h(JSON.stringify({ op, d, t, s: 1 })); }
}

let dataDir: string;
let guilds: unknown[];
let agents: string[];
let fail: "network" | "refused" | null;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-discord-reach-"));
  guilds = [];
  agents = [];
  fail = null;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    agents.push(String((init?.headers as Record<string, string> | undefined)?.["User-Agent"]));
    if (fail === "network") throw new TypeError("fetch failed");
    if (fail === "refused") return new Response(JSON.stringify({ message: "401: Unauthorized" }), { status: 401 });
    if (url.endsWith("/users/@me")) return new Response(JSON.stringify({ id: "999", username: "laxbot" }), { status: 200 });
    if (url.endsWith("/oauth2/applications/@me")) return new Response(JSON.stringify({ id: "555" }), { status: 200 });
    if (url.includes("/users/@me/guilds")) return new Response(JSON.stringify(guilds), { status: 200 });
    return new Response(JSON.stringify({ id: "x" }), { status: 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); rmSync(dataDir, { recursive: true, force: true }); });

function bridge() {
  return new DiscordBridge({
    dataDir, getToken: () => "TOKEN", onMessage: vi.fn(),
    openSocket: () => { const socket = new FakeSocket(); queueMicrotask(() => {
      socket.frame(10, { heartbeat_interval: 60_000 });
      socket.frame(0, { session_id: "S", user: { id: "999", username: "laxbot" } }, "READY");
    }); return socket; },
  });
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("reaching the Discord bot", () => {
  it("links the invite for the bot's application and its profile, and says it is in no server", async () => {
    const b = bridge();
    expect((await b.connect()).state).toBe("connected");
    await settle();
    const status = b.getStatus();
    expect(status.addUrl).toBe(discordInviteUrl("555"));
    expect(status.addUrl).toBe("https://discord.com/oauth2/authorize?client_id=555&scope=bot&permissions=0");
    expect(status.chatUrl).toBe("https://discord.com/users/999");
    expect(status.inServer).toBe(false);
  });

  it("knows once the bot is in a server", async () => {
    guilds = [{ id: "1" }];
    const b = bridge();
    await b.connect();
    await settle();
    expect(b.getStatus().inServer).toBe(true);
  });

  it("sends Discord's User-Agent on every call", async () => {
    await bridge().connect();
    await settle();
    expect(agents.length).toBeGreaterThan(0);
    for (const agent of agents) expect(agent).toMatch(/^DiscordBot \(/);
  });

  it("a network failure is worth retrying; a refused token is not", async () => {
    fail = "network";
    expect(await bridge().connect()).toMatchObject({ state: "error", retryable: true });
    fail = "refused";
    expect(await bridge().connect()).toMatchObject({ state: "error", retryable: false });
  });
});

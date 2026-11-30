import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiscordBridge, sanitizeDiscordIds } from "./bridge.js";
import type { GatewaySocket } from "./gateway.js";

const OWNER = "111111111111111111";
const STRANGER = "222222222222222222";
const DM = "333333333333333333";

class FakeSocket implements GatewaySocket {
  private handlers: Record<string, ((arg: any) => void)[]> = {};
  on(event: string, listener: (arg: any) => void): this { (this.handlers[event] ??= []).push(listener); return this; }
  send(): void {}
  close(): void {}
  frame(op: number, d: unknown, t?: string): void { for (const h of this.handlers.message ?? []) h(JSON.stringify({ op, d, t, s: 1 })); }
}

let dataDir: string;
let posts: { url: string; body: any }[];
let socket: FakeSocket;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-discord-"));
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/users/@me")) return new Response(JSON.stringify({ id: "999", username: "laxbot" }), { status: 200 });
    posts.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(url.endsWith("/typing") ? null : JSON.stringify({ id: "x" }), { status: url.endsWith("/typing") ? 204 : 200 });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); rmSync(dataDir, { recursive: true, force: true }); });

async function connected(onMessage = vi.fn(async () => "Hello back")) {
  const bridge = new DiscordBridge({
    dataDir, getToken: () => "TOKEN", onMessage,
    openSocket: () => { socket = new FakeSocket(); queueMicrotask(() => {
      socket.frame(10, { heartbeat_interval: 60_000 });
      socket.frame(0, { session_id: "S", user: { id: "999", username: "laxbot" } }, "READY");
    }); return socket; },
  });
  expect((await bridge.connect()).state).toBe("connected");
  return { bridge, onMessage };
}

function dm(author: string, content: string, extra: Record<string, unknown> = {}) {
  socket.frame(0, { id: `m-${content}`, channel_id: DM, author: { id: author, username: "pat" }, content, ...extra }, "MESSAGE_CREATE");
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const sentTexts = () => posts.filter((p) => p.url.endsWith(`/channels/${DM}/messages`)).map((p) => p.body.content);

describe("Discord bridge", () => {
  it("refuses everyone while unowned and no claim window is open", async () => {
    const { onMessage } = await connected();
    dm(STRANGER, "hi");
    await settle();
    expect(onMessage).not.toHaveBeenCalled();
    expect(sentTexts()[0]).toContain("no owner yet");
  });

  it("locks to the first sender inside a claim window, runs the message, and replies in the DM", async () => {
    const { bridge, onMessage } = await connected();
    bridge.openOwnerClaimWindow();
    dm(OWNER, "what's on today?");
    await settle();
    expect(bridge.isOwner(OWNER)).toBe(true);
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      from: OWNER, text: "what's on today?", sessionId: `dc-${OWNER}`, deliveryId: "message:m-what's on today?", deliveryTarget: DM,
    }));
    expect(sentTexts()).toEqual(["Locked to your account. Only you can use this bot now.", "Hello back"]);
    expect(posts.every((p) => !p.body || p.body.allowed_mentions?.parse?.length === 0 || p.url.endsWith("/typing"))).toBe(true);
  });

  it("ignores server channels and other bots, and refuses a stranger once owned", async () => {
    const { bridge, onMessage } = await connected();
    bridge.setAllowedChatIds([OWNER]);
    dm(OWNER, "in a server", { guild_id: "444444444444444444" });
    dm(OWNER, "from a bot", { author: { id: OWNER, username: "x", bot: true } });
    dm(STRANGER, "let me in");
    await settle();
    expect(onMessage).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual(["Access denied. This bot is locked to its owner."]);
  });

  it("splits a long reply under Discord's 2,000-character cap", async () => {
    const { bridge } = await connected(vi.fn(async () => "word ".repeat(900)));
    bridge.setAllowedChatIds([OWNER]);
    dm(OWNER, "long please");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(sentTexts().length).toBeGreaterThan(1);
    expect(sentTexts().every((t) => t.length <= 2000)).toBe(true);
  });

  it("keeps only plausible Discord user ids", () => {
    expect([...sanitizeDiscordIds([OWNER, "12", "abc", ` ${STRANGER} `])]).toEqual([OWNER, STRANGER]);
  });
});

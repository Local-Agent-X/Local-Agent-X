import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SlackBridge, sanitizeSlackIds } from "./bridge.js";
import type { SlackSocket } from "./socket.js";

const OWNER = "U0OWNER01";
const STRANGER = "U0OTHER02";
const DM = "D0DMCHAN1";

class FakeSocket implements SlackSocket {
  private handlers: Record<string, ((arg: any) => void)[]> = {};
  on(event: string, listener: (arg: any) => void): this { (this.handlers[event] ??= []).push(listener); return this; }
  send(): void {}
  close(): void {}
  frame(data: unknown): void { for (const h of this.handlers.message ?? []) h(JSON.stringify(data)); }
}

let dataDir: string;
let posts: { method: string; params: URLSearchParams }[];
let socket: FakeSocket;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-slack-"));
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = url.split("/api/")[1];
    if (method === "auth.test") return new Response(JSON.stringify({ ok: true, user_id: "UBOT", user: "laxbot", team: "Acme" }));
    posts.push({ method, params: new URLSearchParams(String(init?.body ?? "")) });
    return new Response(JSON.stringify({ ok: true }));
  }));
});
afterEach(() => { vi.unstubAllGlobals(); rmSync(dataDir, { recursive: true, force: true }); });

async function connected(onMessage = vi.fn(async () => "Hello back")) {
  const bridge = new SlackBridge({
    dataDir, getBotToken: () => "xoxb-T", getAppToken: () => "xapp-T", onMessage,
    socket: {
      openUrl: async () => "wss://socket.test",
      openSocket: () => { socket = new FakeSocket(); queueMicrotask(() => socket.frame({ type: "hello" })); return socket; },
    },
  });
  expect((await bridge.connect()).state).toBe("connected");
  return { bridge, onMessage };
}

let envelope = 0;
function dm(user: string, text: string, extra: Record<string, unknown> = {}, eventId = `Ev${++envelope}`) {
  socket.frame({ envelope_id: `E${envelope}`, type: "events_api", payload: { event_id: eventId, event: { type: "message", channel_type: "im", channel: DM, user, text, ts: "1.0", ...extra } } });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const sentTexts = () => posts.filter((p) => p.method === "chat.postMessage").map((p) => p.params.get("text"));

describe("Slack bridge", () => {
  it("needs both tokens before it connects", async () => {
    const bridge = new SlackBridge({ dataDir, getBotToken: () => "xoxb-T", getAppToken: () => null, onMessage: vi.fn() });
    expect((await bridge.connect()).state).toBe("error");
    expect(bridge.getStatus().error).toContain("SLACK_APP_TOKEN");
  });

  it("locks to the first sender inside a claim window, runs the message, and replies in the DM", async () => {
    const { bridge, onMessage } = await connected();
    bridge.openOwnerClaimWindow();
    dm(OWNER, "status?");
    await settle();
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ from: OWNER, text: "status?", sessionId: `sl-${OWNER}`, deliveryTarget: DM }));
    expect(sentTexts()).toEqual(["Locked to your account. Only you can use this bot now.", "Hello back"]);
    expect(bridge.getStatus().botName).toBe("laxbot (Acme)");
  });

  it("ignores channels, bots, edits and a redelivered event; refuses a stranger", async () => {
    const { bridge, onMessage } = await connected();
    bridge.setAllowedChatIds([OWNER]);
    dm(OWNER, "in a channel", { channel_type: "channel" });
    dm(OWNER, "the app itself", { bot_id: "B1" });
    dm(OWNER, "edited", { subtype: "message_changed" });
    dm(STRANGER, "let me in");
    await settle();
    expect(onMessage).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual(["Access denied. This bot is locked to its owner."]);
    dm(OWNER, "once", {}, "EvSame");
    dm(OWNER, "once", {}, "EvSame");
    await settle();
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps only plausible Slack member ids", () => {
    expect([...sanitizeSlackIds([OWNER, "u0lower01", "C0CHANNEL", "x"])]).toEqual([OWNER, "U0LOWER01"]);
  });
});

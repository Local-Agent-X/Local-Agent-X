import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { handleBotChannelRoutes } from "./bot-channels.js";
import { DiscordBridge, setDiscordBridgeInstance } from "../../discord-bridge/index.js";
import { SlackBridge, setSlackBridgeInstance } from "../../slack-bridge/index.js";
import { TelegramBridge, setTelegramBridgeInstance } from "../../telegram-bridge/index.js";
import type { Role } from "../../rbac.js";
import type { ServerContext } from "../../server-context.js";

type Args = Parameters<typeof handleBotChannelRoutes>;

// Connecting a bot and choosing its owner decide who can drive the agent:
// the user's routes, refused in an agent's role, and every change reaches
// every open tab.

let dataDir = "";
const broadcastAll = vi.fn();
const saved = new Set<string>();

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "bot-channels-"));
  broadcastAll.mockClear();
  saved.clear();
  setDiscordBridgeInstance(new DiscordBridge({ dataDir, getToken: () => null, onMessage: vi.fn() }));
  setSlackBridgeInstance(new SlackBridge({ dataDir, getBotToken: () => null, getAppToken: () => null, onMessage: vi.fn() }));
  setTelegramBridgeInstance(new TelegramBridge({ dataDir, getToken: () => null, onMessage: vi.fn() }));
});
afterEach(() => {
  setDiscordBridgeInstance(null);
  setSlackBridgeInstance(null);
  setTelegramBridgeInstance(null);
  rmSync(dataDir, { recursive: true, force: true });
});

async function call(method: "GET" | "POST", path: string, body: unknown, role: Role = "operator") {
  const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = {
    status: 0,
    body: "",
    writeHead(status: number) { res.status = status; return res; },
    setHeader() { return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  const ctx = { dataDir, broadcastAll, secretsStore: { has: (name: string) => saved.has(name) } } as unknown as ServerContext;
  const handled = await handleBotChannelRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], ctx, role);
  return { handled, status: res.status, body: res.body ? JSON.parse(res.body) : null };
}

describe("bot channel routes", () => {
  it("reports which of the channel's secrets are saved", async () => {
    saved.add("SLACK_BOT_TOKEN");
    const r = await call("GET", "/api/bot-channels/slack/status", null);
    expect(r.body).toMatchObject({ state: "disconnected", hasToken: false, secrets: [{ name: "SLACK_BOT_TOKEN", saved: true }, { name: "SLACK_APP_TOKEN", saved: false }] });
    expect(r.body.next).toMatch(/pastes the bot token in Settings → Communication → Slack/);
  });

  it("refuses an agent's request to claim or set the owner, and changes nothing", async () => {
    const claim = await call("POST", "/api/bot-channels/discord/claim", {}, "agent");
    const owner = await call("POST", "/api/bot-channels/discord/owner", { chatIds: ["111111111111111111"] }, "agent");
    expect([claim.status, owner.status]).toEqual([403, 403]);
    expect((await call("GET", "/api/bot-channels/discord/status", null)).body.allowedChatIds).toEqual([]);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("Disconnect turns the chat channel off, and a Connect that fails does not turn it on", async () => {
    const discord = (await import("../../discord-bridge/index.js")).getDiscordBridgeInstance()!;
    discord.setTurnedOn(true);
    await call("POST", "/api/bot-channels/discord/disconnect", {});
    expect(discord.turnedOn()).toBe(false);
    // No token saved: the connect fails, so nothing comes back after a restart.
    expect((await call("POST", "/api/bot-channels/discord/connect", {})).body.state).toBe("error");
    expect(discord.turnedOn()).toBe(false);
  });

  it("rejects an id that is not the channel's kind before touching a working owner", async () => {
    await call("POST", "/api/bot-channels/slack/owner", { chatIds: ["U0OWNER01"] });
    const bad = await call("POST", "/api/bot-channels/slack/owner", { chatIds: ["123456789012345678"] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("member ID");
    expect((await call("GET", "/api/bot-channels/slack/status", null)).body.allowedChatIds).toEqual(["U0OWNER01"]);
  });

  it("broadcasts every change so other open tabs repaint", async () => {
    await call("POST", "/api/bot-channels/discord/owner", { chatIds: ["111111111111111111"] });
    await call("POST", "/api/bot-channels/discord/disconnect", {});
    expect(broadcastAll).toHaveBeenCalledTimes(2);
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { botChannels: "discord" } });
  });

  it("leaves other paths to other handlers", async () => {
    expect((await call("POST", "/api/telegram/send", { chatId: "1", message: "hi" })).handled).toBe(false);
    expect((await call("GET", "/api/bot-channels/whatsapp/status", null)).handled).toBe(false);
  });
});

// Telegram moved onto these routes from its own; what its old routes did
// must still hold, and what they lacked (the agent refusal, the broadcast)
// now applies to it too.
describe("telegram on the bot channel routes", () => {
  it("reports its token secret and @username field", async () => {
    saved.add("TELEGRAM_BOT_TOKEN");
    const r = await call("GET", "/api/bot-channels/telegram/status", null);
    expect(r.body).toMatchObject({ state: "disconnected", botUsername: null, hasToken: true, secrets: [{ name: "TELEGRAM_BOT_TOKEN", saved: true }] });
  });

  // setAllowedChatIds persists at once, so validating after it would clear a
  // working owner whenever the chat ID was mistyped.
  it("rejects an unusable chat ID without touching the existing owner", async () => {
    await call("POST", "/api/bot-channels/telegram/owner", { chatIds: ["42"] });
    const bad = await call("POST", "/api/bot-channels/telegram/owner", { chatIds: ["not-an-id"] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/whole number.*@userinfobot/);
    expect((await call("GET", "/api/bot-channels/telegram/status", null)).body.allowedChatIds).toEqual(["42"]);
  });

  it("sets a valid owner and allows an explicit clear", async () => {
    const set = await call("POST", "/api/bot-channels/telegram/owner", { chatIds: ["123456789"] });
    expect(set.body).toEqual({ ok: true, chatIds: ["123456789"] });
    const cleared = await call("POST", "/api/bot-channels/telegram/owner", { chatIds: [] });
    expect(cleared.body).toEqual({ ok: true, chatIds: [] });
  });

  it("refuses an agent's claim, owner and connect", async () => {
    for (const action of ["claim", "owner", "connect", "disconnect"]) {
      expect((await call("POST", `/api/bot-channels/telegram/${action}`, { chatIds: ["42"] }, "agent")).status, action).toBe(403);
    }
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("says why a connect with no token failed, and broadcasts it", async () => {
    const r = await call("POST", "/api/bot-channels/telegram/connect", {});
    expect(r.body).toMatchObject({ state: "error", error: expect.stringContaining("@BotFather") });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { botChannels: "telegram" } });
  });
});

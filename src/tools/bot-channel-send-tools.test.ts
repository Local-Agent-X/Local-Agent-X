// Seam: discord_send / slack_send (tools) → the Discord and Slack bridges
// (transport). Registration across the registry, policy and audiences is held
// by the build's registration tests; this holds each tool's own boundary: a
// proactive send reaches the bot's owner only, refuses a disconnected or
// unowned bot, skips a retried duplicate, and puts the channel's formatting on
// the wire in parts under the channel's message cap.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../types.js";
import { discordSend, slackSend } from "./bot-channel-send-tools.js";
import { formatForChannel } from "../channel-formatter.js";
import { setMessagingBridge } from "../session/channel-registry.js";
import { DiscordBridge } from "../discord-bridge/index.js";
import { SlackBridge } from "../slack-bridge/index.js";
import { DISCORD_MESSAGE_LIMIT } from "../discord-bridge/api.js";
import { SLACK_MESSAGE_LIMIT } from "../slack-bridge/api.js";
import { computeArgsFingerprint } from "../approval-decision.js";
import { declaredDestinations, describeDestination } from "../tool-execution/send-destinations.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.data.js";
import { AUDIENCES_BY_TOOL } from "./audience-map.js";

type Sent = { to: string; text: string };

function stubBridge(over: Partial<{ state: string; owners: string[]; sendOk: boolean }> = {}) {
  const sent: Sent[] = [];
  const bridge = {
    getStatus: () => ({ state: over.state ?? "connected", botName: "bot", error: null, allowedChatIds: over.owners ?? ["OWNER1"], claimWindowMsRemaining: 0 }),
    sendMessage: async (to: string, text: string) => { sent.push({ to, text }); return over.sendOk ?? true; },
  };
  return { bridge, sent };
}

const CHANNELS = [
  { channel: "discord" as const, app: "Discord", tool: discordSend },
  { channel: "slack" as const, app: "Slack", tool: slackSend },
];

let unique = 0;
const text = (label: string) => `${label} ${++unique} — did you work out today? **Don't** slack!`;

describe.each(CHANNELS)("$tool.name — boundary + confinement", ({ channel, app, tool }) => {
  const install = (b: unknown) => setMessagingBridge(channel, b as never);
  beforeEach(() => setMessagingBridge(channel, null));
  afterEach(() => setMessagingBridge(channel, null));

  it("refuses when the bot is not set up", async () => {
    const r = await tool.execute({ text: text("alpha") });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not set up/i);
  });

  it("refuses when the bot is disconnected, and sends nothing", async () => {
    const { bridge, sent } = stubBridge({ state: "disconnected" });
    install(bridge);
    const r = await tool.execute({ text: text("bravo") });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not connected/i);
    expect(sent).toHaveLength(0);
  });

  it("refuses when the bot has no owner, even with a user_id", async () => {
    const { bridge, sent } = stubBridge({ owners: [] });
    install(bridge);
    const r = await tool.execute({ text: text("charlie"), user_id: "OWNER1" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/no owner/i);
    expect(sent).toHaveLength(0);
  });

  it("refuses empty text before touching the bridge", async () => {
    const { bridge, sent } = stubBridge();
    install(bridge);
    expect((await tool.execute({ text: "  " })).isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it("sends to the owner by default, in the channel's formatting", async () => {
    const { bridge, sent } = stubBridge();
    install(bridge);
    const t = text("delta");
    const r = await tool.execute({ text: t });
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe(`${app}: sent to OWNER1.`);
    expect(sent).toEqual([{ to: "OWNER1", text: formatForChannel(t, channel).join("\n\n") }]);
  });

  it("REFUSES a user_id that is not the owner and does not send (confinement)", async () => {
    const { bridge, sent } = stubBridge();
    install(bridge);
    const r = await tool.execute({ text: text("echo"), user_id: "ATTACKER9" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not an authorized user/i);
    expect(sent).toHaveLength(0);
  });

  it("skips the same text to the same owner inside the window, and sends different text", async () => {
    const { bridge, sent } = stubBridge();
    install(bridge);
    const t = text("foxtrot");
    expect((await tool.execute({ text: t })).isError).toBeFalsy();
    const again = await tool.execute({ text: t });
    expect(again.isError).toBeFalsy();
    expect(again.metadata).toMatchObject({ skipped: "duplicate" });
    expect(sent).toHaveLength(1);
    await tool.execute({ text: text("golf") });
    expect(sent).toHaveLength(2);
  });

  it("does not record a failed send, so a retry goes out", async () => {
    const failing = stubBridge({ sendOk: false });
    install(failing.bridge);
    const t = text("hotel");
    const r = await tool.execute({ text: t });
    expect(r.isError).toBe(true);
    expect(r.content).toBe(`${app}: FAILED to send to OWNER1.`);
    const working = stubBridge();
    install(working.bridge);
    expect((await tool.execute({ text: t })).isError).toBeFalsy();
    expect(working.sent).toHaveLength(1);
  });

  it("an 'always allow' is keyed by the chat it reaches, never by the text", () => {
    const name = tool.name;
    expect(computeArgsFingerprint(name, { text: "one" })).toBe(computeArgsFingerprint(name, { text: "two" }));
    expect(computeArgsFingerprint(name, { text: "one" })).not.toBe(computeArgsFingerprint(name, { text: "one", user_id: "U42" }));
    const [owner] = declaredDestinations(name, { text: "one" }) ?? [];
    expect(owner).toEqual({ kind: "chat", app, id: "" });
    expect(describeDestination(owner)).toBe(`your ${app} chat`);
  });

  it("is an egress-class send that scheduled and background runs hold", () => {
    expect(TOOL_POLICIES[tool.name]).toMatchObject({ kernel: "http", ariAction: "post", risk: "external-comms", capabilities: ["egress"], offBoxFetch: true });
    expect(AUDIENCES_BY_TOOL[tool.name]).toEqual(expect.arrayContaining(["operator", "spawned-agent"]));
  });
});

// The real bridges, with only the network faked: what reaches the API is the
// formatted text, in parts no longer than the channel's cap, in the owner's DM.
describe("the wire, through the real bridges", () => {
  let dataDir: string;
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "lax-owner-send-")); });
  afterEach(() => {
    setMessagingBridge("discord", null);
    setMessagingBridge("slack", null);
    vi.unstubAllGlobals();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const fakeSocket = (onOpen: (frame: (data: unknown) => void) => void) => {
    const handlers: Record<string, ((arg: unknown) => void)[]> = {};
    const socket = {
      on(event: string, listener: (arg: unknown) => void) { (handlers[event] ??= []).push(listener); return socket; },
      send() {}, close() {},
    };
    queueMicrotask(() => onOpen((data) => { for (const h of handlers.message ?? []) h(JSON.stringify(data)); }));
    return socket;
  };

  it("discord_send posts every part under 2,000 characters to the owner's DM", async () => {
    const OWNER = "111111111111111111";
    const posts: { url: string; body: { content: string } }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/users/@me")) return new Response(JSON.stringify({ id: "999", username: "laxbot" }));
      if (url.endsWith("/users/@me/channels")) return new Response(JSON.stringify({ id: "DM1" }));
      posts.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ id: "m" }));
    }));
    const bridge = new DiscordBridge({
      dataDir, getToken: () => "TOKEN", onMessage: vi.fn(),
      openSocket: () => fakeSocket((frame) => {
        frame({ op: 10, d: { heartbeat_interval: 60_000 }, s: 1 });
        frame({ op: 0, t: "READY", s: 1, d: { session_id: "S", user: { id: "999", username: "laxbot" } } });
      }) as never,
    });
    expect((await bridge.connect()).state).toBe("connected");
    bridge.setAllowedChatIds([OWNER]);
    setMessagingBridge("discord", bridge);

    const long = `${"Reminder: stretch, hydrate, and stand up. ".repeat(110)}| a | b |\n|---|---|\n| 1 | 2 |`;
    const r = await discordSend.execute({ text: long });
    expect(r.isError).toBeFalsy();
    expect(posts.length).toBeGreaterThan(1);
    expect(posts.every((p) => p.url.endsWith("/channels/DM1/messages") && p.body.content.length <= DISCORD_MESSAGE_LIMIT)).toBe(true);
    expect(posts.map((p) => p.body.content).join(" ")).not.toContain("|---|");
    bridge.disconnect();
  });

  it("slack_send posts every part under Slack's cap to the owner's DM, in mrkdwn", async () => {
    const OWNER = "U0OWNER01";
    const posts: URLSearchParams[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = url.split("/api/")[1];
      if (method === "auth.test") return new Response(JSON.stringify({ ok: true, user_id: "UBOT", user: "laxbot", team: "Acme" }));
      if (method === "conversations.open") return new Response(JSON.stringify({ ok: true, channel: { id: "D0DM" } }));
      posts.push(new URLSearchParams(String(init?.body ?? "")));
      return new Response(JSON.stringify({ ok: true }));
    }));
    const bridge = new SlackBridge({
      dataDir, getBotToken: () => "xoxb-T", getAppToken: () => "xapp-T", onMessage: vi.fn(),
      socket: { openUrl: async () => "wss://socket.test", openSocket: () => fakeSocket((frame) => frame({ type: "hello" })) as never },
    });
    expect((await bridge.connect()).state).toBe("connected");
    bridge.setAllowedChatIds([OWNER]);
    setMessagingBridge("slack", bridge);

    const long = `**Weekly check-in.** ${"Did you hit the gym, eat well and sleep eight hours? ".repeat(120)}`;
    const r = await slackSend.execute({ text: long });
    expect(r.isError).toBeFalsy();
    expect(posts.length).toBeGreaterThan(1);
    expect(posts.every((p) => p.get("channel") === "D0DM" && (p.get("text") ?? "").length <= SLACK_MESSAGE_LIMIT)).toBe(true);
    expect(posts[0].get("text")).toMatch(/^\*Weekly check-in\.\*/);
    bridge.disconnect();
  });
});

// The four owner sends share one body; a name typo in a definition would
// leave a send with a schema the model cannot fill.
describe("owner send schemas", () => {
  it.each([discordSend, slackSend] as ToolDefinition[])("$name takes text, an optional picture or video and an optional user_id", (tool) => {
    const params = tool.parameters as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(params.properties)).toEqual(["text", "image", "video", "user_id"]);
    expect(params.required).toEqual(["text"]);
  });
});

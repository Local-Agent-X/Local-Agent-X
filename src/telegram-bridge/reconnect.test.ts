/**
 * Reconnecting the bot: the read position belongs to one bot, the poll loop to
 * one connect. A position carried from another bot makes Telegram forget the
 * new bot's messages; one lost for the same bot makes Telegram send again what
 * was already handled. A stopped loop that wakes under a later connect polls
 * beside it with the old token (409 Conflict).
 *
 * The fake follows Telegram's getUpdates rules: an update below the offset is
 * confirmed and forgotten, the rest are delivered again, and a call with
 * nothing to deliver is held open.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const apiCall = vi.fn();
const sendMessage = vi.fn(async (_token: string, _chatId: string, _text: string) => true);
vi.mock("./api.js", () => ({
  apiCall: (...args: unknown[]) => apiCall(...args),
  sendMessage: (token: string, chatId: string, text: string) => sendMessage(token, chatId, text),
  sendVoice: vi.fn(),
  sendPhoto: vi.fn(),
  sendVideo: vi.fn(),
}));
vi.mock("./inbound.js", () => ({
  describeNonTextMessage: vi.fn(),
  dispatchReply: vi.fn(async () => true),
  transcribeInboundVoice: vi.fn(async () => ""),
}));

import type { InboundHandler } from "../messaging-bridge/dm-turn.js";
import { TelegramBridge } from "./bridge.js";

type Update = { update_id: number; message: unknown };
const BOT_IDS: Record<string, number> = { "bot-a": 1, "bot-b": 2 };

let dataDir: string;
let token: string;
let queues: Record<string, Update[]>;
let onMessage: Mock<InboundHandler>;
let bridge: TelegramBridge;
/** Stands in for the queue when a test needs a getUpdates that fails. */
let failPoll: (() => Promise<unknown>) | null;
/** Polls from this offset up fail on the network, so Telegram never sees them. */
let unreachableFrom: number;

const update = (id: number, text: string, chatId = 42): Update =>
  ({ update_id: id, message: { chat: { id: chatId }, from: { first_name: "Peter" }, text } });
const polls = () => apiCall.mock.calls
  .filter((call) => call[1] === "getUpdates")
  .map((call) => ({ token: call[0] as string, offset: call[2].offset as number }));
const handled = () => onMessage.mock.calls.map((call) => call[0].text);
const sent = () => sendMessage.mock.calls.map((call) => ({ chatId: call[1], text: call[2] }));

function heldOpen(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  dataDir = mkdtempSync(join(tmpdir(), "tg-reconnect-"));
  token = "bot-a";
  queues = { "bot-a": [], "bot-b": [] };
  failPoll = null;
  unreachableFrom = Infinity;
  sendMessage.mockClear();
  onMessage = vi.fn<InboundHandler>(async () => null);
  apiCall.mockReset();
  apiCall.mockImplementation(async (tok: string, method: string, body?: { offset: number }, signal?: AbortSignal) => {
    if (method === "getMe") return { ok: true, result: { id: BOT_IDS[tok], is_bot: true, first_name: tok, username: tok } };
    if (method !== "getUpdates") return { ok: true };
    if (failPoll) return failPoll();
    if (body!.offset >= unreachableFrom) throw new Error("ECONNREFUSED");
    queues[tok] = queues[tok].filter((u) => u.update_id >= body!.offset);
    return queues[tok].length > 0 ? { ok: true, result: [...queues[tok]] } : heldOpen(signal!);
  });
  bridge = new TelegramBridge({ dataDir, getToken: () => token, onMessage });
  bridge.setAllowedChatIds(["42"]);
});

afterEach(async () => {
  bridge.disconnect();
  await vi.advanceTimersByTimeAsync(60_000);
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("the read position belongs to one bot", () => {
  it("reads a different bot from the beginning, so its lower update ids are answered", async () => {
    queues["bot-a"] = [update(500, "to a")];
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(handled()).toEqual(["to a"]);
    expect(polls().at(-1)).toEqual({ token: "bot-a", offset: 501 });

    bridge.disconnect();
    token = "bot-b";
    queues["bot-b"] = [update(7, "to b")];
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(polls().find((p) => p.token === "bot-b")).toEqual({ token: "bot-b", offset: 0 });
    expect(handled()).toEqual(["to a", "to b"]);
    expect(polls().at(-1)).toEqual({ token: "bot-b", offset: 8 });
  });

  it("does not take a different bot's update for the old bot's unfinished one with the same id", async () => {
    onMessage.mockImplementationOnce(() => new Promise(() => {}));
    queues["bot-a"] = [update(7, "to a")];
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(300);

    token = "bot-b";
    queues["bot-b"] = [update(7, "to b")];
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(handled()).toEqual(["to a", "to b"]);
    expect(polls().at(-1)).toEqual({ token: "bot-b", offset: 8 });
  });

  it("keeps the same bot's position without running its unfinished message twice", async () => {
    queues["bot-a"] = [update(499, "earlier")];
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    bridge.disconnect();

    let finish = (_reply: null) => {};
    onMessage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    queues["bot-a"] = [update(500, "long job")];
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(300);

    bridge.disconnect();
    const before = polls().length;
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(polls()[before]).toEqual({ token: "bot-a", offset: 500 });

    finish(null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(handled()).toEqual(["earlier", "long job"]);
    expect(polls().at(-1)).toEqual({ token: "bot-a", offset: 501 });
  });

  it("keeps the same bot's position after its messages were confirmed", async () => {
    queues["bot-a"] = [update(500, "first")];
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);

    bridge.disconnect();
    const before = polls().length;
    queues["bot-a"].push(update(501, "second"));
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(polls()[before]).toEqual({ token: "bot-a", offset: 501 });
    expect(handled()).toEqual(["first", "second"]);
  });
});

describe("the same bot reconnecting before Telegram learned an update was handled", () => {
  /** Handles update 500, then disconnects with the poll that would confirm it lost. */
  async function handleThenDisconnectUnconfirmed(only: Update): Promise<void> {
    queues["bot-a"] = [only];
    unreachableFrom = 501;
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(600);
    expect(polls().at(-1)).toEqual({ token: "bot-a", offset: 501 });
    expect(queues["bot-a"]).toEqual([only]);
    bridge.disconnect();
    unreachableFrom = Infinity;
  }

  it("answers an over-long message once", async () => {
    await handleThenDisconnectUnconfirmed(update(500, "x".repeat(10_001)));
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sent()).toEqual([{ chatId: "42", text: "Message too long (max 10,000 characters)." }]);
    expect(queues["bot-a"]).toEqual([]);
  });

  it("answers an over-long message once when a later turn is still running", async () => {
    onMessage.mockImplementationOnce(() => new Promise(() => {}));
    queues["bot-a"] = [update(500, "x".repeat(10_001)), update(501, "long job")];
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(300);
    expect(queues["bot-a"]).toHaveLength(2);

    bridge.disconnect();
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sent()).toHaveLength(1);
    expect(handled()).toEqual(["long job"]);
  });

  it("does not make a refused stranger the owner from the refused message", async () => {
    bridge.setAllowedChatIds([]);
    await handleThenDisconnectUnconfirmed(update(500, "let me in", 666));
    expect(sent()).toEqual([{ chatId: "666", text: expect.stringContaining("no owner yet") }]);

    expect(bridge.openOwnerClaimWindow().ok).toBe(true);
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(bridge.getStatus().allowedChatIds).toEqual([]);
    expect(sent()).toHaveLength(1);
    expect(handled()).toEqual([]);

    queues["bot-a"].push(update(501, "mine", 42));
    bridge.disconnect();
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(bridge.getStatus().allowedChatIds).toEqual(["42"]);
  });

  it("hands an ordinary message to the agent once", async () => {
    await handleThenDisconnectUnconfirmed(update(500, "hi"));
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(handled()).toEqual(["hi"]);
  });
});

describe("a stopped poll loop never polls again", () => {
  it.each([
    ["an error answer", async () => ({ ok: false, error_code: 502, description: "Bad Gateway" })],
    ["a network error", async () => { throw new Error("ECONNREFUSED"); }],
  ])("exits when it wakes from the backoff after %s", async (_name, fail) => {
    failPoll = fail;
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(polls()).toHaveLength(1);

    bridge.disconnect();
    token = "bot-b";
    failPoll = null;
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(polls().map((p) => p.token)).toEqual(["bot-a", "bot-b"]);
  });

  it("does not report a refused old token against the new connection", async () => {
    let answer = (_result: unknown) => {};
    failPoll = () => new Promise((resolve) => { answer = resolve; });
    await bridge.connect();
    await vi.advanceTimersByTimeAsync(0);

    token = "bot-b";
    failPoll = null;
    await bridge.connect();
    answer({ ok: false, error_code: 401, description: "Unauthorized" });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(bridge.getStatus()).toMatchObject({ state: "connected", error: null, botUsername: "bot-b" });
  });
});

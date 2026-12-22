// A chat's Claude cache is kept from expiring while the person is away: the
// last request is sent again with max_tokens 0 shortly before its entry would
// expire, at most three times a pause, and never again for a chat whose
// keep-alive missed. Every keep-alive lands in the cost ledger.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tracked = vi.hoisted(() => [] as unknown[][]);
// settings.json stands in for every file the prompt is built from.
const settingsFile = vi.hoisted(() => `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/keep-alive-settings-${process.pid}.json`);
vi.mock("../settings.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../settings.js")>()), settingsPath: () => settingsFile }));
vi.mock("../cost-tracker.js", () => ({ trackUsage: (...args: unknown[]) => { tracked.push(args); } }));
vi.mock("../providers/usage-windows.js", () => ({ recordProviderUsage: () => {} }));
vi.mock("../auth/anthropic.js", () => ({ getAnthropicDirectToken: async () => "fresh-token" }));

import { rmSync, writeFileSync } from "node:fs";
import { streamViaAPI } from "./stream-api.js";
import {
  _pendingKeepAlive, _resetKeepAliveForTests, armKeepAlive, CACHE_TTL_MS, FIRE_AT_FRACTION, holdKeepAlive,
  keepAliveBody, KEEP_ALIVES_PER_PAUSE, type KeepAliveTarget,
} from "./cache-keep-alive.js";

const BODY = { model: "claude-opus-5-5", max_tokens: 64000, stream: true, messages: [{ role: "user", content: "hi" }], thinking: { type: "adaptive" } };
const sent: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
let reply = { cache_read_input_tokens: 50_000, cache_creation_input_tokens: 0, input_tokens: 3 };

function target(over: Partial<KeepAliveTarget> = {}): KeepAliveTarget {
  return {
    sessionId: "chat-1", model: "claude-opus-5-5", body: BODY, headers: { "x-api-key": "sk-test" },
    subscription: false, ttlMs: CACHE_TTL_MS["5m"], startedAt: Date.now(), cachedTokens: 50_000, ...over,
  };
}
const fireAt = (ttl: number) => ttl * FIRE_AT_FRACTION;

beforeEach(() => {
  writeFileSync(settingsFile, "{}");
  vi.useFakeTimers();
  sent.length = 0;
  tracked.length = 0;
  reply = { cache_read_input_tokens: 50_000, cache_creation_input_tokens: 0, input_tokens: 3 };
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    sent.push({ headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    return new Response(JSON.stringify({ content: [], stop_reason: "max_tokens", usage: reply }), { status: 200 });
  }));
});
afterEach(() => {
  rmSync(settingsFile, { force: true });
  _resetKeepAliveForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("keepAliveBody", () => {
  it("is the same request with no reply and no stream", () => {
    expect(keepAliveBody(BODY)).toEqual({ ...BODY, stream: false, max_tokens: 0 });
  });
  it("is null for what the API refuses max_tokens 0 with", () => {
    expect(keepAliveBody({ ...BODY, thinking: { type: "enabled", budget_tokens: 3000 } })).toBeNull();
    expect(keepAliveBody({ ...BODY, output_config: { format: { type: "json_schema" } } })).toBeNull();
    expect(keepAliveBody({ ...BODY, tool_choice: { type: "any" } })).toBeNull();
    expect(keepAliveBody({ ...BODY, tool_choice: { type: "tool", name: "x" } })).toBeNull();
    expect(keepAliveBody({ ...BODY, output_config: { effort: "low" } })).not.toBeNull();
  });
});

describe("armKeepAlive", () => {
  it("sends the request again shortly before the entry expires, three times a pause, then stops", async () => {
    armKeepAlive(target());
    await vi.advanceTimersByTimeAsync(fireAt(CACHE_TTL_MS["5m"]) - 1000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ max_tokens: 0, stream: false, messages: BODY.messages, thinking: BODY.thinking });
    await vi.advanceTimersByTimeAsync(fireAt(CACHE_TTL_MS["5m"]) * 5);
    expect(sent).toHaveLength(KEEP_ALIVES_PER_PAUSE);
    expect(_pendingKeepAlive("chat-1")).toBeUndefined();
  });

  it("writes each keep-alive to the cost ledger as a cache read with no output", async () => {
    armKeepAlive(target());
    await vi.advanceTimersByTimeAsync(fireAt(CACHE_TTL_MS["5m"]));
    expect(tracked[0]).toEqual(["chat-1", "claude-opus-5-5", "anthropic-api", 3, 0, undefined, undefined, { readTokens: 50_000, writeTokens: 0 }, "cache-keep-alive"]);
  });

  it("is held by the chat's next real request", async () => {
    armKeepAlive(target());
    holdKeepAlive("chat-1");
    await vi.advanceTimersByTimeAsync(CACHE_TTL_MS["1h"]);
    expect(sent).toHaveLength(0);
  });

  it("on the subscription, waits out most of the hour and sends a renewed sign-in", async () => {
    armKeepAlive(target({ subscription: true, ttlMs: CACHE_TTL_MS["1h"], headers: { authorization: "Bearer old", "user-agent": "claude-cli/9", "anthropic-beta": "oauth-2025-04-20,thinking-display-updates-2026-08-18" } }));
    await vi.advanceTimersByTimeAsync(fireAt(CACHE_TTL_MS["1h"]) - 1000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    // ...and the request's own betas: its body is sent as it was, and a field a
    // beta unlocks (thinking.display "updates") is refused without that beta.
    expect(sent[0].headers).toMatchObject({ authorization: "Bearer fresh-token", "user-agent": "claude-cli/9", "anthropic-beta": "oauth-2025-04-20,thinking-display-updates-2026-08-18" });
    expect(tracked[0][6]).toBe("oauth");
  });

  it("stops for good in a chat whose keep-alive wrote the prefix instead of reading it", async () => {
    reply = { cache_read_input_tokens: 0, cache_creation_input_tokens: 50_000, input_tokens: 3 };
    armKeepAlive(target());
    await vi.advanceTimersByTimeAsync(fireAt(CACHE_TTL_MS["5m"]) * 4);
    expect(sent).toHaveLength(1);
    armKeepAlive(target());
    await vi.advanceTimersByTimeAsync(CACHE_TTL_MS["1h"]);
    expect(sent).toHaveLength(1);
  });

  it("leaves a small prefix, and a request that cannot be sent without a reply, alone", async () => {
    armKeepAlive(target({ cachedTokens: 500 }));
    armKeepAlive(target({ sessionId: "chat-2", body: { ...BODY, tool_choice: { type: "any" } } }));
    await vi.advanceTimersByTimeAsync(CACHE_TTL_MS["1h"]);
    expect(sent).toHaveLength(0);
  });
});

// A keep-alive warms the prefix the chat's next message will send; when that
// prompt is no longer the one cached, every keep-alive is paid for nothing.
describe("the prompt before the conversation", () => {
  it("is warmed on a chat whose requests keep the same head", async () => {
    armKeepAlive(target());
    armKeepAlive(target({ body: { ...BODY, messages: [...BODY.messages, { role: "assistant", content: "yo" }] } }));
    await vi.advanceTimersByTimeAsync(fireAt(CACHE_TTL_MS["5m"]));
    expect(sent).toHaveLength(1);
  });

  it("is not warmed when the head changed between the chat's last two requests", async () => {
    armKeepAlive(target({ body: { ...BODY, system: [{ type: "text", text: "memory: A" }] } }));
    armKeepAlive(target({ body: { ...BODY, system: [{ type: "text", text: "memory: B" }] } }));
    await vi.advanceTimersByTimeAsync(CACHE_TTL_MS["1h"]);
    expect(sent).toHaveLength(0);
    expect(_pendingKeepAlive("chat-1")).toBeUndefined();
  });

  it("is not warmed once a file it is built from changed since the last request", async () => {
    const { utimesSync } = await import("node:fs");
    armKeepAlive(target());
    writeFileSync(settingsFile, JSON.stringify({ model: "claude-sonnet-5-5" }));
    utimesSync(settingsFile, new Date(), new Date(Date.now() + 5_000));
    await vi.advanceTimersByTimeAsync(CACHE_TTL_MS["1h"]);
    expect(sent).toHaveLength(0);
    expect(tracked).toHaveLength(0);
  });
});

describe("streamViaAPI and the keep-alive", () => {
  const sse = (events: Array<Record<string, unknown>>) => events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const answer = sse([
    { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000 } } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } },
    { type: "message_delta", usage: { output_tokens: 5 }, delta: { stop_reason: "end_turn" } },
  ]);
  async function chatTurn(keepCacheWarm: boolean) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(answer, { status: 200 })));
    for await (const _ of streamViaAPI({
      token: "sk-ant-api03-test", model: "claude-sonnet-4-6", systemPrompt: "test",
      messages: [{ role: "user", content: "hi" }], sessionId: "chat-9", cacheConversation: true, keepCacheWarm,
    })) { /* drain */ }
  }

  it("arms one for a person's chat once its reply is in", async () => {
    await chatTurn(true);
    expect(_pendingKeepAlive("chat-9")).toEqual({ left: KEEP_ALIVES_PER_PAUSE });
  });
  it("arms none for anything else", async () => {
    await chatTurn(false);
    expect(_pendingKeepAlive("chat-9")).toBeUndefined();
  });
});

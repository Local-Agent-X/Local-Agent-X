// Every provider says what keeps its prompt cache from expiring while a person
// is away from a chat.
//
// It was built for Claude first (anthropic-client/cache-keep-alive.ts), and the
// owner's rule is that a change in the model path lands for every provider
// (AGENTS.md). A keep-alive is only honest where the provider publishes a cache
// lifetime that a request renews and a way to renew it without a reply; where
// it does not, sending requests on a guessed timer spends the user's money on
// nothing. So each provider is listed with what it gets and why, and a new one
// fails this test until it is added.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _pendingKeepAlive, _resetKeepAliveForTests, CACHE_TTL_MS, KEEP_ALIVES_PER_PAUSE } from "../anthropic-client/cache-keep-alive.js";
import {
  awaitIdle, createAnthropicAdapter, resetBus, resetCanonicalRuntime, resetScheduler, runChatViaCanonical,
  type AnthropicAdapterOptions, type CanonicalChatContext,
} from "../canonical-loop/index.js";
import { createPromptTelemetry, measurePromptSection } from "../prompt-telemetry.js";
import type { SecurityLayer } from "../security/index.js";
import type { ServerEvent } from "../types.js";
import { PROVIDER_IDS, type ProviderId } from "./provider-ids.js";

type KeepAlive = { how: "replay" } | { how: "none"; why: string };

const KEEP_ALIVE: Record<ProviderId, KeepAlive> = {
  // A read renews an entry for its full TTL at no extra cost, and a request
  // with max_tokens 0 reads the prefix without a reply: the chat's last
  // request is sent so before the entry expires (cache-keep-alive.ts).
  anthropic: { how: "replay" },
  "anthropic-api": { how: "replay" },
  codex: { how: "none", why: "The Codex CLI holds the conversation and sends its own requests; there is no request on this side to send again." },
  openai: { how: "none", why: "The cache is automatic and kept for a time that depends on load (minutes, up to an hour), not a lifetime a request renews; a keep-alive would also have to generate at least one token." },
  xai: { how: "none", why: "Grok caches automatically and publishes no cache lifetime that a request renews, so there is no time to send one ahead of." },
  gemini: { how: "none", why: "Gemini's implicit cache publishes no lifetime that a request renews; its explicit caches are a separate, billed store, not a keep-alive." },
  local: { how: "none", why: "A local server keeps the prompt's state as long as the model stays loaded, which the residency hold already does (local-runtimes/residency.ts); nothing expires to renew." },
  "ollama-cloud": { how: "none", why: "Hosted Ollama publishes no prompt cache lifetime that a request renews." },
  cerebras: { how: "none", why: "Cerebras publishes no prompt cache lifetime that a request renews." },
  custom: { how: "none", why: "An endpoint the user adds can be anything; nothing is known about its cache to renew." },
};

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("prompt cache keep-alive, every provider", () => {
  it("lists every provider, and no other", () => {
    expect(Object.keys(KEEP_ALIVE).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it("gives every provider without a keep-alive its reason", () => {
    for (const [id, k] of Object.entries(KEEP_ALIVE)) {
      if (k.how === "none") expect(k.why.length, id).toBeGreaterThan(40);
    }
  });

  it("turns the keep-alive on for a person's chat on the providers that have one", () => {
    // Both Anthropic entries run the one adapter the chat runner registers.
    const runner = readFileSync(join(SRC, "canonical-loop/chat-runner/register-adapter.ts"), "utf-8");
    expect(runner).toContain("keepCacheWarm: true");
    const transport = readFileSync(join(SRC, "canonical-loop/adapters/anthropic-transport.ts"), "utf-8");
    expect(transport).toContain("keepCacheWarm: req.keepCacheWarm");
  });
});

// The same wiring, run: a chat turn through the chat runner, its adapter and
// its transport, with only the Claude API's replies made up.
describe("a person's Claude chat, sent through the real transport", () => {
  const MODEL = "claude-sonnet-4-6";
  const CACHED = 40_000;
  const SUBSCRIPTION_TOKEN = "made-up-subscription-token";
  const API_KEY = "sk-ant-api03-made-up";

  interface Sent { at: number; headers: Record<string, string>; body: { max_tokens: number; messages: unknown[] } }
  const sent: Sent[] = [];
  /** A keep-alive asks for no reply; a chat's own request always has room for one. */
  const keepAlives = () => sent.filter((r) => r.body.max_tokens === 0);
  const turns = () => sent.filter((r) => r.body.max_tokens > 0);

  const ANSWER = [
    { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: CACHED, cache_creation_input_tokens: 0 } } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } },
    { type: "message_delta", usage: { output_tokens: 5 }, delta: { stop_reason: "end_turn" } },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

  beforeEach(() => {
    sent.length = 0;
    vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", SUBSCRIPTION_TOKEN);
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== "https://api.anthropic.com/v1/messages") throw new Error(`unexpected request to ${String(url)}`);
      const body = JSON.parse(init?.body as string) as Sent["body"];
      sent.push({ at: Date.now(), headers: init?.headers as Record<string, string>, body });
      return body.max_tokens === 0
        ? new Response(JSON.stringify({ content: [], usage: { input_tokens: 3, cache_read_input_tokens: CACHED, cache_creation_input_tokens: 0 } }), { status: 200 })
        : new Response(ANSWER, { status: 200 });
    }));
    // The turn runs at normal speed; the wait after it is skipped over.
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(async () => {
    _resetKeepAliveForTests();
    vi.useRealTimers();
    await awaitIdle(3_000);
    resetScheduler();
    resetCanonicalRuntime();
    resetBus();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function chat(sessionId: string, message: string, signIn: Pick<CanonicalChatContext["prepared"], "provider" | "apiKey" | "authSource">): CanonicalChatContext {
    const systemPrompt = "You are a helpful assistant.";
    const measurement = measurePromptSection("test-system", "static", systemPrompt);
    return {
      message, sessionId, tools: [], security: {} as SecurityLayer,
      prepared: {
        ...signIn, model: MODEL, systemPrompt, tools: [], cleanHistory: [], images: [],
        temperature: 0, maxIterations: 3, reasoningEffort: "medium", recall: null, backgroundCompletions: [],
        renderedPromptSections: [{ id: "test-system", label: "Test System", type: "static", policy: "required", text: systemPrompt, measurement }],
        localModelCapabilityProfile: null,
        promptTelemetry: createPromptTelemetry({
          profile: "full", provider: signIn.provider, model: MODEL, prompt: systemPrompt, tools: [],
          allToolCount: 0, historyMessageCount: 0, sections: [measurement],
        }),
      },
    };
  }

  it.each([
    { provider: "anthropic", apiKey: "", authSource: "oauth", ttlMs: CACHE_TTL_MS["1h"], credential: { authorization: `Bearer ${SUBSCRIPTION_TOKEN}` } },
    { provider: "anthropic-api", apiKey: API_KEY, authSource: "secrets-store", ttlMs: CACHE_TTL_MS["5m"], credential: { "x-api-key": API_KEY } },
  ] as const)("on $provider, is kept warm before its cache expires", async ({ ttlMs, credential, ...signIn }) => {
    const sessionId = `keep-warm-${signIn.provider}`;
    const events: ServerEvent[] = [];
    for await (const event of runChatViaCanonical(chat(sessionId, "remember the blue door", signIn))) events.push(event);

    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(turns()).toHaveLength(1);
    expect(keepAlives()).toHaveLength(0);
    expect(_pendingKeepAlive(sessionId)).toEqual({ left: KEEP_ALIVES_PER_PAUSE });

    await vi.advanceTimersByTimeAsync(ttlMs);
    await vi.waitFor(() => expect(keepAlives()).toHaveLength(1));
    const [turn] = turns();
    const [keepAlive] = keepAlives();
    expect(keepAlive.at).toBeGreaterThan(turn.at);
    expect(keepAlive.at).toBeLessThan(turn.at + ttlMs);
    expect(JSON.stringify(keepAlive.body.messages)).toContain("remember the blue door");
    expect(keepAlive.body.messages).toEqual(turn.body.messages);
    expect(keepAlive.headers).toMatchObject(credential);
  });

  it.each<{ name: string; options: AnthropicAdapterOptions }>([
    { name: "with the keep-alive off", options: { sessionId: "not-warm" } },
    { name: "with no chat to keep warm", options: { keepCacheWarm: true } },
  ])("sends none for a turn $name", async ({ options }) => {
    const adapter = createAnthropicAdapter({ model: MODEL, systemPrompt: "test", preferDirectHttp: true, ...options });
    const result = await adapter.runTurn({
      opId: "op-not-warm", turnIdx: 0, tools: [], messages: [{ messageId: "u0", role: "user", content: { text: "hi" } }],
    }, () => {});

    expect(result.terminalReason).toBe("done");
    expect(turns()).toHaveLength(1);
    expect(_pendingKeepAlive("not-warm")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(CACHE_TTL_MS["1h"]);
    expect(keepAlives()).toHaveLength(0);
  });
});

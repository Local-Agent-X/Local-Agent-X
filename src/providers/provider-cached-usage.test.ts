// Every provider's cached tokens reach the ledger.
//
// A tool loop re-sends its whole prompt each step and the provider bills the
// repeated part at a tenth of the input rate or less. Gemini's count of it was
// never read, so a chat Google billed at $4.85 was recorded as $22.33
// (2027-01-01); Codex and the OpenAI-compatible path had each dropped theirs
// before. So every file that opens a provider stream is listed here with the
// wire field it reads, each field is proved at the parser that reads it, and a
// new file fails this test until it is added.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const createMock = vi.fn();
vi.mock("openai", () => ({
  default: class { chat = { completions: { create: createMock } }; },
}));
vi.mock("./types.js", () => ({
  hasNoToolSupport: vi.fn(() => false),
  markNoToolSupport: vi.fn(),
  hasParamUnsupported: vi.fn(() => false),
  markParamUnsupported: vi.fn(),
}));

import { newSseState, sseEvents } from "../anthropic-client/stream-events.js";
import { buildDoneEvent, createCliStreamState, processStreamLine } from "../anthropic-client/stream-cli/stream-parse.js";
import { createCodexStreamState, processCodexEvent } from "../codex-client/stream-parse.js";
import type { CodexStreamEvent } from "../codex-client/types.js";
import { GeminiNativeAdapter } from "../canonical-loop/adapters/gemini-native.js";
import { usageCostUsd } from "../cost-tracker.js";
import type { StreamChunk } from "./adapter/types.js";
import { parseOllamaChatStream } from "./adapters/ollama-native-stream.js";
import { OpenAIHttpAdapter } from "./adapters/openai-http.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

const CACHED_COUNT_READ_FROM: Record<string, string> = {
  "canonical-loop/adapters/anthropic-transport.ts": "cache_read_input_tokens, beside input_tokens (HTTP and CLI)",
  "canonical-loop/adapters/codex-transport.ts": "relays providers/adapters/codex-cli.ts",
  "providers/adapters/codex-cli.ts": "input_tokens_details.cached_tokens, inside input_tokens",
  "providers/adapters/openai-http.ts": "prompt_tokens_details.cached_tokens, inside prompt_tokens (Grok, GPT, every OpenAI-compatible endpoint)",
  "canonical-loop/adapters/gemini-native-transport.ts": "cachedContentTokenCount, inside promptTokenCount",
  "providers/adapters/ollama-native.ts": "prompt_eval_cached_count, inside prompt_eval_count",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [p] : [];
  });
}

async function geminiTurn(frames: unknown[]): Promise<Record<string, unknown>> {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\r\n\r\n`).join("");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
  const adapter = new GeminiNativeAdapter({ model: "gemini-4-neon", apiKey: "k" });
  const result = await adapter.runTurn({ opId: "op-g", turnIdx: 1, messages: [], tools: [] }, () => {});
  return result.providerState.providerPayload as Record<string, unknown>;
}

const reply = (text: string, usageMetadata: unknown, finishReason?: string) =>
  ({ candidates: [{ content: { parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }], usageMetadata });

afterEach(() => { vi.unstubAllGlobals(); });

describe("the cached part of a prompt", () => {
  it("is accounted for by every file that opens a provider stream", () => {
    const opens = ["providers", "canonical-loop/adapters", "anthropic-client", "codex-client"]
      .flatMap((d) => sourceFiles(join(SRC, d)))
      .filter((f) => /\*\s*stream\(/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split("\\").join("/"));
    expect(opens.sort()).toEqual(Object.keys(CACHED_COUNT_READ_FROM).sort());
  });

  it("is read from Claude over HTTP", () => {
    const s = newSseState();
    [...sseEvents({ type: "message_start", message: { usage: { input_tokens: 20, cache_read_input_tokens: 900 } } }, s, (n) => n)];
    expect(s).toMatchObject({ inputTokens: 20, cacheReadTokens: 900 });
  });

  it("is read from Claude through the CLI", () => {
    const state = createCliStreamState();
    const line = JSON.stringify({ type: "result", result: "ok", usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 900 } });
    [...processStreamLine(line, state, new Set())];
    expect(buildDoneEvent(state)).toMatchObject({ usage: { inputTokens: 20, cacheReadTokens: 900 } });
  });

  it("is read from Codex", async () => {
    const state = createCodexStreamState();
    const completed = { type: "response.completed", response: { id: "r", output: [], usage: { input_tokens: 1000, output_tokens: 5, input_tokens_details: { cached_tokens: 900 } } } };
    for await (const _ of processCodexEvent(completed as unknown as CodexStreamEvent, state, "codex-test")) { /* drain */ }
    expect(state.usage).toMatchObject({ inputTokens: 1000, cachedTokens: 900 });
  });

  it("is read from an OpenAI-compatible endpoint", async () => {
    createMock.mockResolvedValue({
      controller: { abort: vi.fn() },
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] };
        yield { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 900 } } };
      },
    });
    const chunks: StreamChunk[] = [];
    for await (const c of new OpenAIHttpAdapter().stream({
      apiKey: "sk-test", model: "grok-test", systemPrompt: "sys", messages: [{ role: "user", content: "go" }], tools: [],
    })) chunks.push(c);
    expect(chunks).toContainEqual({ type: "usage", promptTokens: 1000, completionTokens: 5, cachedTokens: 900 });
  });

  it("is read from Ollama", async () => {
    const line = JSON.stringify({ message: { content: "ok" }, done: true, done_reason: "stop", prompt_eval_count: 1000, prompt_eval_cached_count: 900, eval_count: 5 });
    const chunks: StreamChunk[] = [];
    for await (const c of parseOllamaChatStream(new Response(`${line}\n`).body!, { startedAt: Date.now() })) chunks.push(c);
    expect(chunks).toContainEqual({ type: "usage", promptTokens: 1000, completionTokens: 5, cachedTokens: 900 });
  });

  it("is read from Gemini, with its thinking counted as the output Google bills it as", async () => {
    const payload = await geminiTurn([
      reply("o", { promptTokenCount: 1000, cachedContentTokenCount: 900, thoughtsTokenCount: 30 }),
      reply("k", { promptTokenCount: 1000, candidatesTokenCount: 5, thoughtsTokenCount: 40 }, "STOP"),
    ]);
    expect(payload).toMatchObject({ usageInputTokens: 1000, usageOutputTokens: 45, promptCachedTokens: 900 });
  });
});

describe("Gemini's recorded usage", () => {
  it("names no cached count when Google reported none", async () => {
    const payload = await geminiTurn([reply("ok", { promptTokenCount: 1000, candidatesTokenCount: 5 }, "STOP")]);
    expect(payload).toMatchObject({ usageInputTokens: 1000, usageOutputTokens: 5 });
    expect("promptCachedTokens" in payload).toBe(false);
  });

  it("prices cached tokens at Google's rate: $0.15 a million on Neon, not $3", () => {
    expect(usageCostUsd("gemini-4-neon", 0, 0, { readTokens: 1_000_000 })).toBeCloseTo(0.15, 10);
  });
});

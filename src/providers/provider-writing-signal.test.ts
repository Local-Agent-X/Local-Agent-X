// Every provider says when its model is still writing a tool call.
//
// A model can spend minutes writing one call's arguments (a file's contents)
// with no reply text and no finished call. A provider that streams the call in
// pieces reports each piece as `tool_input`; the adapters turn that into a
// heartbeat, which keeps the run from reading as stalled (the job panel) or
// silent (the build's silence limit). It was first done for Claude only, and
// the owner's rule is that a fix in the model path lands for every provider
// (AGENTS.md). So every file that opens a provider stream is listed here with
// how it meets the rule, and a new one fails this test until it is added.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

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
import { createCliStreamState, processStreamLine } from "../anthropic-client/stream-cli/stream-parse.js";
import { createCodexStreamState, processCodexEvent } from "../codex-client/stream-parse.js";
import type { CodexStreamEvent } from "../codex-client/types.js";
import { OpenAIHttpAdapter } from "./adapters/openai-http.js";
import type { StreamChunk } from "./adapter/types.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Each file that opens a provider stream, and how a tool call still being
 * written is reported on it. `pieces`: the provider streams the arguments and
 * each piece is a `tool_input` (proved below, at the parser that reads them).
 * `whole`: the provider sends a tool call only when it is complete, so there
 * is nothing to report meanwhile; the run then shows as waiting on its model,
 * from the signal sent as each model call starts (agent-runner/run.ts).
 */
const PROVIDER_STREAMS: Record<string, { pieces: string } | { whole: string }> = {
  "canonical-loop/adapters/anthropic-transport.ts": { pieces: "anthropic-client/stream-events.ts (HTTP) and stream-cli/stream-parse.ts (CLI): input_json_delta" },
  "canonical-loop/adapters/codex-transport.ts": { pieces: "relays providers/adapters/codex-cli.ts" },
  "providers/adapters/codex-cli.ts": { pieces: "codex-client/stream-parse.ts: response.function_call_arguments.delta" },
  "providers/adapters/openai-http.ts": { pieces: "delta.tool_calls[].function.arguments (Grok, GPT, every OpenAI-compatible endpoint)" },
  "canonical-loop/adapters/gemini-native-transport.ts": { whole: "generateContent streams a functionCall part complete, never its arguments in pieces" },
  "providers/adapters/ollama-native.ts": { whole: "/api/chat streams message.tool_calls complete (ollama-native-stream.ts)" },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [p] : [];
  });
}

describe("a tool call still being written", () => {
  it("is accounted for by every file that opens a provider stream", () => {
    const opens = ["providers", "canonical-loop/adapters", "anthropic-client", "codex-client"]
      .flatMap((d) => sourceFiles(join(SRC, d)))
      .filter((f) => /\*\s*stream\(/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split("\\").join("/"));
    expect(opens.sort()).toEqual(Object.keys(PROVIDER_STREAMS).sort());
  });

  it("Claude over HTTP reports each piece of the arguments", () => {
    const s = newSseState();
    const out = [
      { type: "content_block_start", content_block: { type: "tool_use", id: "t1", name: "write" } },
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{\"path\":" } },
    ].flatMap((frame) => [...sseEvents(frame, s, (n) => n)]);
    expect(out).toEqual([{ type: "tool_input", name: "write", delta: "{\"path\":" }]);
  });

  it("Claude through the CLI reports each piece of the arguments", () => {
    const line = JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{\"path\":" } } });
    expect([...processStreamLine(line, createCliStreamState(), new Set(["write"]))]).toEqual([{ type: "tool_input", name: "" }]);
  });

  it("Codex reports each piece of the arguments", async () => {
    const state = createCodexStreamState();
    const drain = async (event: unknown) => {
      const out = [];
      for await (const y of processCodexEvent(event as CodexStreamEvent, state, "codex-test")) out.push(y);
      return out;
    };
    await drain({ type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "write" } });
    expect(await drain({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta: "{\"path\":" })).toEqual([{ type: "tool_input", name: "write" }]);
  });

  it("an OpenAI-compatible endpoint reports each piece of the arguments", async () => {
    createMock.mockResolvedValue({
      controller: { abort: vi.fn() },
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "write", arguments: "{\"path\":" } }] } }] };
        yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"a.ts\"}" } }] } }] };
        yield { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
      },
    });
    const chunks: StreamChunk[] = [];
    for await (const c of new OpenAIHttpAdapter().stream({
      apiKey: "sk-test", model: "grok-test", systemPrompt: "sys", messages: [{ role: "user", content: "go" }],
      tools: [],
    })) chunks.push(c);
    expect(chunks.filter((c) => c.type === "tool_input")).toEqual([{ type: "tool_input", name: "write" }, { type: "tool_input", name: "write" }]);
    expect(chunks.filter((c) => c.type === "tool_call")).toEqual([{ type: "tool_call", id: "call_1", name: "write", arguments: "{\"path\":\"a.ts\"}" }]);
  });
});

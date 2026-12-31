// A one-shot answer to a prompt the runtime cut to fit is discarded
// (worker-parity.md, chunk 16). Every dispatch provider is decided here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMProvider } from "../llm-dispatch.js";

const windows = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("../context-manager/model-windows.js", () => ({ resolveContextWindow: windows.resolve }));

import { promptCutToFit } from "./prompt-fit.js";
import { callOllama } from "./ollama.js";
import { callOpenAICompatible } from "./hosted.js";
import { _resetResidencyCache } from "../local-runtimes/residency.js";
import { JUDGMENT_LIVENESS } from "./stream-liveness.js";

beforeEach(() => { _resetResidencyCache(); windows.resolve.mockReturnValue({ tokens: 8_192, provenance: "floor" }); });
afterEach(() => vi.unstubAllGlobals());

/** How each provider's one-shot call learns its prompt was cut. A new
 *  provider fails to compile until it is decided. */
const CUT_PROMPT_CAUGHT: Record<LLMProvider, "runtime count" | "api error"> = {
  ollama: "runtime count",
  local: "runtime count",       // LM Studio, llama.cpp, vLLM: OpenAI-compatible usage
  anthropic: "api error",
  "anthropic-api": "api error",
  openai: "api error",
  xai: "api error",
  codex: "api error",
  gemini: "api error",
  "ollama-cloud": "runtime count", // Ollama's own cut, on the OpenAI wire
  custom: "runtime count",         // whatever serves it: the count is read
};

describe("promptCutToFit", () => {
  it("reports the window a prompt overflowed, and nothing for one that fit", () => {
    expect(promptCutToFit("m", 20_000, 16_384)).toBe(16_384);
    expect(promptCutToFit("m", 16_000, 16_384)).toBeNull();
    expect(promptCutToFit("m", undefined, 16_384)).toBeNull();
  });

  it("acts only on a measured window, never a guessed one", () => {
    expect(promptCutToFit("m", 20_000)).toBeNull();
    windows.resolve.mockReturnValue({ tokens: 16_384, provenance: "probed" });
    expect(promptCutToFit("m", 20_000)).toBe(16_384);
  });

  it("every provider is decided", () => {
    expect(Object.keys(CUT_PROMPT_CAUGHT).sort()).toEqual(["anthropic", "anthropic-api", "codex", "custom", "gemini", "local", "ollama", "ollama-cloud", "openai", "xai"]);
  });
});

function ollamaFetch(generate: () => Response) {
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) =>
    String(url).endsWith("/api/ps")
      ? new Response(JSON.stringify({ models: [{ name: "q:27b", context_length: 16_384 }] }), { status: 200 })
      : generate()));
}

const ndjson = (lines: object[]) => new Response(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", { status: 200 });

describe("the Ollama leg", () => {
  it("discards the answer when Ollama reports more prompt tokens than the window it ran at", async () => {
    ollamaFetch(() => new Response(JSON.stringify({ response: "tail answer", prompt_eval_count: 21_000, eval_count: 5 }), { status: 200 }));
    expect(await callOllama("p", "q:27b", 0, 64, 1000)).toBeNull();
  });

  it("keeps an answer to a prompt that fit", async () => {
    ollamaFetch(() => new Response(JSON.stringify({ response: "whole answer", prompt_eval_count: 9_000, eval_count: 5 }), { status: 200 }));
    expect(await callOllama("p", "q:27b", 0, 64, 1000)).toBe("whole answer");
  });

  it("reads the count from a streamed reply's last line too", async () => {
    ollamaFetch(() => ndjson([{ response: "tail" }, { response: "", done: true, prompt_eval_count: 21_000 }]));
    expect(await callOllama("p", "q:27b", 0, 64, 1000, undefined, false, JUDGMENT_LIVENESS)).toBeNull();
    ollamaFetch(() => ndjson([{ response: "ok" }, { response: "", done: true, prompt_eval_count: 900 }]));
    expect(await callOllama("p", "q:27b", 0, 64, 1000, undefined, false, JUDGMENT_LIVENESS)).toBe("ok");
  });
});

describe("the OpenAI-compatible leg (LM Studio, llama.cpp, vLLM)", () => {
  const sse = (chunks: object[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { status: 200 });

  it("asks for the counts when streaming, and discards an answer over the loaded window", async () => {
    windows.resolve.mockReturnValue({ tokens: 8_192, provenance: "probed" });
    const spy = vi.fn(async () => sse([{ choices: [{ delta: { content: "tail" } }] }, { choices: [], usage: { prompt_tokens: 12_000 } }]));
    vi.stubGlobal("fetch", spy);
    const out = await callOpenAICompatible("local", null, "http://127.0.0.1:1234/v1", "p", "gemma", 0, 64, 1000, undefined, "lm-studio", undefined, undefined, JUDGMENT_LIVENESS);
    expect(out).toBeNull();
    const body = JSON.parse(String((spy.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it("keeps an answer that fit, streamed or not", async () => {
    windows.resolve.mockReturnValue({ tokens: 8_192, provenance: "probed" });
    vi.stubGlobal("fetch", vi.fn(async () => sse([{ choices: [{ delta: { content: "ok" } }] }, { choices: [], usage: { prompt_tokens: 600 } }])));
    expect(await callOpenAICompatible("local", null, "http://127.0.0.1:1234/v1", "p", "gemma", 0, 64, 1000, undefined, "lm-studio", undefined, undefined, JUDGMENT_LIVENESS)).toBe("ok");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "whole" } }], usage: { prompt_tokens: 600 } }), { status: 200 })));
    expect(await callOpenAICompatible("local", null, "http://127.0.0.1:1234/v1", "p", "gemma", 0, 64, 1000, undefined, "lm-studio")).toBe("whole");
  });
});

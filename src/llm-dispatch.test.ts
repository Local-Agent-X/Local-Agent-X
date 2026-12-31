import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import type { LocalRuntimeInfo } from "./local-runtimes/types.js";

// Which Ollama models this box "has installed". dispatch() must read this
// rather than a pinned id — a hardcoded default 404s on every box that
// didn't happen to pull it (regression: "llama3:8b", April–July 2026).
let localRuntimes: LocalRuntimeInfo[] | null = null;

vi.mock("./local-runtimes/index.js", () => ({
  getLocalRuntimes: () => localRuntimes,
  refreshLocalRuntimes: vi.fn(async () => localRuntimes ?? []),
}));

// The user's chat provider and their localClassifierModel pin: the two inputs
// providers/background-model.ts answers "which model runs background work" from.
let providerContext: { provider: string; apiKey: string; model: string } | null = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
let pinnedClassifier: string | undefined;
vi.mock("./providers/resolve-provider-context.js", () => ({
  resolveProviderContext: vi.fn(async () => providerContext),
}));
vi.mock("./settings.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./settings.js")>();
  return {
    ...real,
    getSetting: ((key: string) => (key === "localClassifierModel" ? pinnedClassifier : real.getSetting(key))) as typeof real.getSetting,
  };
});

import { dispatch, dispatchMaxTokens, dispatchModel, dispatchStructuredOutputEnabled, THINKING_HEADROOM_TOKENS } from "./llm-dispatch.js";
import { isReasoningModel } from "./providers/registry.js";
import { resolveCredential } from "./auth/resolve.js";
import { streamAnthropicResponse } from "./anthropic-client/index.js";
import { streamCodexResponse } from "./codex-client/index.js";
import { backgroundModelFor, PROVIDERS } from "./providers/registry.js";
import { normalizeAnthropicModel } from "./anthropic-models.js";

function ollamaRuntime(models: LocalRuntimeInfo["models"]): LocalRuntimeInfo {
  return {
    kind: "ollama",
    id: "ollama@127.0.0.1:11434",
    label: "Ollama",
    endpoint: { baseUrl: "http://127.0.0.1:11434", origin: "auto" },
    chatBaseUrl: "http://127.0.0.1:11434/v1",
    models,
    refreshedAt: 1,
  };
}

const INSTALLED = ollamaRuntime([
  { id: "gpt-oss:120b", contextWindow: null, tools: true, sizeBytes: 65e9 },
  { id: "qwen3.6:27b", contextWindow: null, tools: true, sizeBytes: 17e9 },
  { id: "mxbai-embed-large:latest", contextWindow: 512, tools: false, sizeBytes: 0.6e9 },
]);

// Credential resolution is mocked so the request-shape tests below can drive
// dispatch() against a stubbed fetch — nothing here touches the network or
// the real secrets store.
vi.mock("./auth/resolve.js", () => ({
  resolveCredential: vi.fn(async () => ({ credential: "sk-ant-api-test-key" })),
}));

// Canonical Anthropic client mocked so the subscription-auth tests can assert
// dispatch routes through it (CLI proxy) instead of a direct fetch.
// An API key's request is the real client's, against the stubbed fetch.
vi.mock("./anthropic-client/index.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./anthropic-client/index.js")>();
  return {
    streamAnthropicResponse: vi.fn(async function* (options: { token: string }) {
      if (options.token.startsWith("sk-ant-api")) { yield* real.streamAnthropicResponse(options as never); return; }
      yield { type: "text", delta: "cli-proxy-reply" };
      yield { type: "done", stopReason: "end_turn" };
    }),
  };
});

// Codex client mocked so the codex vision test can assert dispatch forwards the
// image content (convertMessagesToInput maps it to input_image downstream).
vi.mock("./codex-client/index.js", () => ({
  streamCodexResponse: vi.fn(async function* () {
    yield { type: "text", delta: "codex-reply" };
    yield { type: "done", stopReason: "completed" };
  }),
}));

// A dispatch runs on the model the user is on. The provider's declared fast tier
// (claude-haiku-4-5, gpt-5.4-mini) is a model the account may not serve, and the
// protocol curator's whole report was lost on it (2026-10-25).
describe("dispatchModel — the user's chat model, never the fast tier", () => {
  it("is the chat model when the user is chatting on this provider", async () => {
    providerContext = { provider: "anthropic", apiKey: "k", model: "claude-opus-5-5" };
    expect(await dispatchModel("anthropic")).toBe("claude-opus-5-5");
    providerContext = { provider: "codex", apiKey: "k", model: "gpt-6-astra" };
    expect(await dispatchModel("codex")).toBe("gpt-6-astra");
  });

  it("is the provider's default model when the user is chatting elsewhere", async () => {
    providerContext = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
    for (const p of ["xai", "openai", "codex", "anthropic"] as const) {
      expect(await dispatchModel(p)).toBe(PROVIDERS[p].defaultModel);
      expect(await dispatchModel(p)).not.toBe(backgroundModelFor(p, ""));
    }
  });

  // The defaults ride the raw wire. Repo convention is GA alias ids, never dated
  // snapshots (registry.ts), so the pin is: a registered catalog id that
  // normalization passes through byte-identical.
  it("the anthropic default resolves to a real registered runtime id", async () => {
    providerContext = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
    const model = await dispatchModel("anthropic");
    expect(PROVIDERS.anthropic.models).toContain(model);
    expect(normalizeAnthropicModel(model)).toBe(model);
  });

  // A thinking model spends the cap thinking first; on one whose thinking cannot
  // be turned off, an 80-token cap (the memory resolver) would never reach the
  // answer. The cap is a guard, not a spend.
  it("raises a tight cap to the headroom floor only on a model whose thinking is always on", () => {
    expect(dispatchMaxTokens("anthropic", "claude-opus-5-5", 80)).toBe(THINKING_HEADROOM_TOKENS);
    expect(dispatchMaxTokens("anthropic", "claude-fable-5", 8000)).toBe(8000);
    expect(dispatchMaxTokens("anthropic", "claude-opus-5", 80)).toBe(80);
    expect(dispatchMaxTokens("anthropic", "claude-haiku-4-5", 80)).toBe(80);
    // Gemini has no "thinking off" either: a model of its that reasons gets the room.
    expect(dispatchMaxTokens("gemini", "gemini-3.1-pro-preview", 80)).toBe(THINKING_HEADROOM_TOKENS);
    expect(dispatchMaxTokens("custom", "custom-model", 80)).toBe(80);
    expect(dispatchMaxTokens("openai", "gpt-6.2-sol", 80)).toBe(80);
    expect(dispatchMaxTokens("openai", "gpt-5.6-sol", 80)).toBe(80);
  });
});

// The registry's structuredOutput capability flag is the single source of
// truth for whether dispatch forwards responseFormat — no hardcoded provider
// list allowed to drift away from it.
describe("dispatchStructuredOutputEnabled reads the canonical registry", () => {
  it("mirrors capabilities.structuredOutput for every dispatch provider", () => {
    for (const p of ["xai", "openai", "codex", "anthropic"] as const) {
      expect(dispatchStructuredOutputEnabled(p)).toBe(PROVIDERS[p].capabilities.structuredOutput === true);
    }
    // The two openai-compat dispatch paths advertise it today.
    expect(dispatchStructuredOutputEnabled("openai")).toBe(true);
    expect(dispatchStructuredOutputEnabled("xai")).toBe(true);
  });
});

// The `images` option: text-only calls (no images) must produce the exact
// pre-images body, and a vision call carries the screenshot on whichever
// provider is in play — Anthropic image blocks, openai/xai image_url blocks —
// while Codex (no image transport) degrades to null.
describe("dispatch request shape (fetch stubbed — no network)", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localRuntimes = [INSTALLED];
    fetchSpy = vi.fn(async (url: unknown) => new Response(
      String(url).startsWith("https://api.anthropic.com/")
        ? [
            { type: "content_block_delta", delta: { type: "text_delta", text: "anthropic-reply" } },
            { type: "message_delta", delta: { stop_reason: "end_turn" } },
          ].map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")
        : JSON.stringify({ choices: [{ message: { content: "openai-reply" } }] }),
      { status: 200 },
    ));
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Ollama dispatch first reads /api/ps so it never resizes a loaded model
  // (local-runtimes/residency.ts dispatchNumCtx); that probe isn't the request.
  const requestCalls = () => fetchSpy.mock.calls.filter((c) => !String(c[0]).endsWith("/api/ps"));

  function sentBody(): Record<string, unknown> {
    expect(requestCalls()).toHaveLength(1);
    return JSON.parse(requestCalls()[0][1].body as string) as Record<string, unknown>;
  }

  // Model-explicit: haiku-4-5 is a legacy (non-adaptive) id, so `temperature`
  // rides on the wire. The adaptive family is pinned to NO temperature below.
  it("anthropic (legacy model) WITHOUT images sends the exact pre-images body (string content, no extra keys)", async () => {
    const out = await dispatch({ prompt: "ping", provider: "anthropic", anthropicModel: "claude-haiku-4-5" });
    expect(out).toBe("anthropic-reply");
    expect(sentBody()).toEqual({ model: "claude-haiku-4-5", max_tokens: 200, temperature: 0, stream: true, messages: [{ role: "user", content: "ping" }] });
  });

  // Fable 5 / Opus 5 / Opus 4.7+ / Sonnet 5 return 400 "`temperature` is
  // deprecated for this model" — forwarding the classifier's 0 nulled every
  // API-key call. toEqual on the parsed wire body: absent key = never sent.
  // The dispatch wants the answer, not a reasoning pass. Omitting `thinking` is
  // not "off" on these models (it runs adaptive and spends the cap), so the body
  // carries the model's own off-shape: an explicit disabled block where the model
  // takes one, and low effort. Fable 5 cannot turn thinking off, so it gets low
  // effort and the headroom cap instead.
  const DISABLED_BLOCK = ["claude-opus-5", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-5"];
  it.each(DISABLED_BLOCK)("anthropic adaptive model %s: API-key body carries NO temperature, thinking disabled, low effort", async (model) => {
    await dispatch({ prompt: "ping", provider: "anthropic", anthropicModel: model });
    expect(sentBody()).toEqual({
      model, max_tokens: 200, stream: true, thinking: { type: "disabled" }, output_config: { effort: "low" }, messages: [{ role: "user", content: "ping" }],
    });
  });

  it("anthropic always-on model claude-fable-5: NO temperature, no thinking block, low effort, the headroom cap", async () => {
    await dispatch({ prompt: "ping", provider: "anthropic", anthropicModel: "claude-fable-5" });
    expect(sentBody()).toEqual({
      model: "claude-fable-5", max_tokens: THINKING_HEADROOM_TOKENS, stream: true, output_config: { effort: "low" }, messages: [{ role: "user", content: "ping" }],
    });
  });

  it("anthropic WITH images prepends base64 PNG blocks before the text block", async () => {
    await dispatch({ prompt: "judge this", provider: "anthropic", images: ["QUJD"] });
    const body = sentBody();
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
          { type: "text", text: "judge this" },
        ],
      },
    ]);
  });

  it("anthropic with an EMPTY images array behaves as if images were absent (default = the provider's default model)", async () => {
    await dispatch({ prompt: "ping", provider: "anthropic", images: [] });
    expect(sentBody().model).toBe(PROVIDERS.anthropic.defaultModel);
    expect(sentBody().messages).toEqual([{ role: "user", content: "ping" }]);
  });

  it("anthropic with no model named runs on the user's chat model when that is Anthropic", async () => {
    providerContext = { provider: "anthropic", apiKey: "k", model: "claude-opus-5" };
    try {
      await dispatch({ prompt: "ping", provider: "anthropic" });
      expect(sentBody().model).toBe("claude-opus-5");
    } finally {
      providerContext = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
    }
  });

  // Newer OpenAI models take max_completion_tokens and 400 the whole request on
  // max_tokens; the cap is a guard rail, so the leg retries once without it.
  it("openai: a 400 naming max_tokens as unsupported retries once without the cap", async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "capless-reply" } }] }), { status: 200 }));
    const out = await dispatch({ prompt: "ping", provider: "openai", openaiModel: "gpt-5.6-sol" });
    expect(out).toBe("capless-reply");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const retried = JSON.parse(requestCalls()[1][1].body as string) as Record<string, unknown>;
    expect(retried.model).toBe("gpt-5.6-sol");
    expect("max_tokens" in retried).toBe(false);
  });

  it("openai WITH images carries image_url blocks and grades with the given (non-background) model", async () => {
    await dispatch({ prompt: "judge this", provider: "openai", openaiModel: "gpt-5.5", images: ["QUJD"] });
    const body = sentBody();
    expect(body.model).toBe("gpt-5.5");
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
          { type: "text", text: "judge this" },
        ],
      },
    ]);
  });

  it("xai WITH images carries image_url blocks on the api.x.ai endpoint", async () => {
    await dispatch({ prompt: "judge this", provider: "xai", xaiModel: "grok-4.5", images: ["QUJD"] });
    expect(fetchSpy.mock.calls[0][0]).toBe("https://api.x.ai/v1/chat/completions");
    const body = sentBody();
    expect(body.model).toBe("grok-4.5");
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
          { type: "text", text: "judge this" },
        ],
      },
    ]);
  });

  it("codex WITH images forwards image_url content to the codex client (→ input_image downstream)", async () => {
    const out = await dispatch({ prompt: "judge this", provider: "codex", images: ["QUJD"] });
    expect(out).toBe("codex-reply");
    expect(fetchSpy).not.toHaveBeenCalled();
    const call = vi.mocked(streamCodexResponse).mock.calls[0][0] as { messages: Array<{ content: unknown }> };
    expect(call.messages[0].content).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      { type: "text", text: "judge this" },
    ]);
  });

  it("codex: a stream that closed before the reply finished is no completion", async () => {
    // The client ends a dropped stream like a finished one, minus the stop
    // reason; the text that had arrived used to come back as the answer.
    vi.mocked(streamCodexResponse).mockImplementationOnce(async function* () {
      yield { type: "text", delta: '{"facts": [{"content": "half a fa' };
      yield { type: "done" };
    } as never);
    expect(await dispatch({ prompt: "extract", provider: "codex" })).toBeNull();
  });

  // A VALID strict schema — strict mode requires `required` covering every
  // property and `additionalProperties: false`, or real OpenAI 400s on it.
  const RESPONSE_FORMAT = {
    type: "json_schema" as const,
    name: "verdict",
    schema: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    },
    strict: true,
  };

  it("openai passes responseFormat through as the OpenAI response_format wire shape", async () => {
    await dispatch({ prompt: "ping", provider: "openai", responseFormat: RESPONSE_FORMAT });
    expect(sentBody().response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "verdict", schema: RESPONSE_FORMAT.schema, strict: true },
    });
  });

  it("xai passes responseFormat through identically (same openai-compat body)", async () => {
    await dispatch({ prompt: "ping", provider: "xai", responseFormat: RESPONSE_FORMAT });
    const body = sentBody();
    expect(fetchSpy.mock.calls[0][0]).toBe("https://api.x.ai/v1/chat/completions");
    expect(body.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "verdict", schema: RESPONSE_FORMAT.schema, strict: true },
    });
  });

  it("openai WITHOUT responseFormat sends the plain body: the provider's default model, low effort if it reasons", async () => {
    await dispatch({ prompt: "ping", provider: "openai" });
    const model = PROVIDERS.openai.defaultModel;
    expect(sentBody()).toEqual({
      model,
      temperature: 0,
      max_tokens: 200,
      messages: [{ role: "user", content: "ping" }],
      ...(isReasoningModel("openai", model) ? { reasoning_effort: "low" } : {}),
    });
  });

  it("anthropic (legacy model) drops responseFormat silently — body unchanged", async () => {
    await dispatch({ prompt: "ping", provider: "anthropic", anthropicModel: "claude-haiku-4-5", responseFormat: RESPONSE_FORMAT });
    expect(sentBody()).toEqual({ model: "claude-haiku-4-5", max_tokens: 200, temperature: 0, stream: true, messages: [{ role: "user", content: "ping" }] });
  });

  it("ollama drops responseFormat silently — body unchanged", async () => {
    await dispatch({ prompt: "ping", provider: "ollama", responseFormat: RESPONSE_FORMAT });
    const body = sentBody();
    expect(requestCalls()[0][0]).toBe("http://127.0.0.1:11434/api/generate");
    expect("response_format" in body).toBe(false);
  });

  // A dispatch that names no model runs on the one background model
  // providers/background-model.ts picks: the user's pin, else the chat model.
  // Regression 2026-10-14: the smallest installed model was picked instead, so
  // the memory resolver loaded llama3.2:3b beside the 27B chat model and the
  // pair overfilled the GPU (chat prefill 3-14x slower while both were loaded).
  describe("an unnamed local model is the background model, never the smallest installed", () => {
    const WITH_SMALL = ollamaRuntime([
      { id: "gpt-oss:120b", contextWindow: null, tools: true, sizeBytes: 65e9 },
      { id: "qwen3.6:27b", contextWindow: null, tools: true, sizeBytes: 17e9 },
      { id: "llama3.2:3b-classifier", contextWindow: null, tools: false, sizeBytes: 2e9 },
    ]);

    beforeEach(() => {
      localRuntimes = [WITH_SMALL];
      providerContext = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
      pinnedClassifier = undefined;
    });
    afterEach(() => {
      providerContext = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
      pinnedClassifier = undefined;
    });

    it("runs on the chat model when nothing is pinned, though a smaller model is installed", async () => {
      await dispatch({ prompt: "ping", provider: "ollama" });
      expect(sentBody().model).toBe("qwen3.6:27b");
    });

    it("runs on the user's localClassifierModel pin when there is one", async () => {
      pinnedClassifier = "llama3.2:3b-classifier";
      await dispatch({ prompt: "ping", provider: "ollama" });
      expect(sentBody().model).toBe("llama3.2:3b-classifier");
    });

    it("an explicit caller model still wins", async () => {
      await dispatch({ prompt: "ping", provider: "ollama", ollamaModel: "gpt-oss:120b" });
      expect(sentBody().model).toBe("gpt-oss:120b");
    });

    it("the background model answers without a thinking pass unless the caller asks for one", async () => {
      // 2026-10-18: the resolver's 80 tokens went to reasoning on qwen3.6:27b
      // and the OP= line never came, on every call.
      await dispatch({ prompt: "ping", provider: "ollama" });
      expect(sentBody().think).toBe(false);
      fetchSpy.mockClear();
      await dispatch({ prompt: "ping", provider: "ollama", think: true });
      expect(sentBody().think).toBe(true);
    });

    it("a caller that names its model keeps the runtime's thinking default", async () => {
      await dispatch({ prompt: "ping", provider: "ollama", ollamaModel: "gpt-oss:120b" });
      expect("think" in sentBody()).toBe(false);
    });

    it("no pin and no local chat model → null WITHOUT a wire call, never a guessed model", async () => {
      providerContext = { provider: "anthropic", apiKey: "k", model: "claude-opus-5-5" };
      expect(await dispatch({ prompt: "ping", provider: "ollama" })).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it("a 400 with responseFormat sent retries exactly once WITHOUT it, then succeeds", async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response("Invalid schema for response_format 'verdict'", { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "healed-reply" } }] }), { status: 200 }));
    const out = await dispatch({ prompt: "ping", provider: "openai", responseFormat: RESPONSE_FORMAT });
    expect(out).toBe("healed-reply");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(fetchSpy.mock.calls[0][1].body as string) as Record<string, unknown>;
    const retryBody = JSON.parse(fetchSpy.mock.calls[1][1].body as string) as Record<string, unknown>;
    expect("response_format" in firstBody).toBe(true);
    expect("response_format" in retryBody).toBe(false);
    // Everything else in the retry body is identical to the first send.
    const { response_format: _rf, ...firstRest } = firstBody;
    expect(retryBody).toEqual(firstRest);
  });

  it("a second failure after the responseFormat retry degrades to null as before", async () => {
    fetchSpy
      .mockResolvedValueOnce(new Response("bad response_format", { status: 400 }))
      .mockResolvedValueOnce(new Response("still broken", { status: 400 }));
    const out = await dispatch({ prompt: "ping", provider: "xai", responseFormat: RESPONSE_FORMAT });
    expect(out).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("a 400 WITHOUT responseFormat sent does not retry — one call, null", async () => {
    fetchSpy.mockResolvedValueOnce(new Response("context length exceeded", { status: 400 }));
    const out = await dispatch({ prompt: "ping", provider: "openai" });
    expect(out).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("anthropic API keys go through the canonical client, over direct HTTP with x-api-key, never Bearer", async () => {
    vi.mocked(streamAnthropicResponse).mockClear();
    await dispatch({ prompt: "ping", provider: "anthropic" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const headers = fetchSpy.mock.calls[0][1].headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant-api-test-key");
    expect(headers["Authorization"]).toBeUndefined();
    expect(vi.mocked(streamAnthropicResponse)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(streamAnthropicResponse).mock.calls[0][0]).toMatchObject({ token: "sk-ant-api-test-key" });
  });
});

// Regression lock for the banned subscription-auth path: Anthropic banned
// direct HTTP for subscription credentials (429 since April 2026). A
// subscription-style token must NEVER be Bearer-fetched to api.anthropic.com —
// it routes through the canonical streamAnthropicResponse (CLI proxy) instead.
describe("anthropic subscription auth never hits direct HTTP", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(streamAnthropicResponse).mockClear();
    fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ content: [{ text: "banned-http-reply" }] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(resolveCredential).mockImplementation(async () => ({ credential: "sk-ant-api-test-key" }) as never);
  });

  it("oauth: token routes via the canonical client, zero direct fetches", async () => {
    vi.mocked(resolveCredential).mockResolvedValueOnce({ credential: "oauth:sub-token" } as never);
    const out = await dispatch({ prompt: "ping", provider: "anthropic" });
    expect(out).toBe("cli-proxy-reply");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(streamAnthropicResponse)).toHaveBeenCalledTimes(1);
    // Credential passes through UNSTRIPPED so the client's own
    // subscription-auth branch (CLI proxy) engages.
    expect(vi.mocked(streamAnthropicResponse).mock.calls[0][0]).toMatchObject({
      token: "oauth:sub-token",
      messages: [{ role: "user", content: "ping" }],
    });
  });

  it("sk-ant-oat setup-token also routes via the canonical client (not just oauth: prefix)", async () => {
    vi.mocked(resolveCredential).mockResolvedValueOnce({ credential: "sk-ant-oat01-abc" } as never);
    const out = await dispatch({ prompt: "ping", provider: "anthropic" });
    expect(out).toBe("cli-proxy-reply");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(streamAnthropicResponse)).toHaveBeenCalledTimes(1);
  });

  it("rejectOAuth degrades a subscription credential to null without any network or CLI call", async () => {
    vi.mocked(resolveCredential).mockResolvedValueOnce({ credential: "oauth:sub-token" } as never);
    const out = await dispatch({ prompt: "ping", provider: "anthropic", rejectOAuth: true });
    expect(out).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vi.mocked(streamAnthropicResponse)).not.toHaveBeenCalled();
  });

  it("subscription auth WITH images routes through the CLI proxy carrying image_url content (no direct fetch)", async () => {
    vi.mocked(resolveCredential).mockResolvedValueOnce({ credential: "oauth:sub-token" } as never);
    const out = await dispatch({ prompt: "judge", provider: "anthropic", images: ["QUJD"] });
    // No longer degraded: convertUserContent maps the image_url part to an
    // Anthropic image block, so Claude-on-subscription vision works.
    expect(out).toBe("cli-proxy-reply");
    expect(fetchSpy).not.toHaveBeenCalled();
    const call = vi.mocked(streamAnthropicResponse).mock.calls[0][0] as { messages: Array<{ content: unknown }> };
    expect(call.messages[0].content).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      { type: "text", text: "judge" },
    ]);
  });
});

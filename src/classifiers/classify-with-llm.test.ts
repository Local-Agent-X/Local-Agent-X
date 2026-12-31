import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Capture what model the classifier actually dispatches. The registry is NOT
// mocked — we assert the real backgroundModelFor() wiring resolves grok-4.3
// (chat) down to grok-4.20-0309-non-reasoning (background).
const dispatchMock = vi.fn(async (_opts: Record<string, unknown>) => "NO — not a give-up");
vi.mock("../llm-dispatch.js", () => ({ dispatch: dispatchMock }));

// Provider context + residency are swappable per test. vi.hoisted because,
// unlike llm-dispatch (lazily imported by the module under test), these are
// STATIC imports — their mock factories run while the module graph loads.
const mocks = vi.hoisted(() => ({
  ctx: { provider: "xai", apiKey: "k", model: "grok-4.3" },
  isModelResident: vi.fn(async (): Promise<boolean | null> => null),
  isServingChat: vi.fn((_model: string): boolean => false),
  warmModel: vi.fn(),
  dispatchNumCtx: vi.fn(async (): Promise<number | undefined> => 16_384),
  whenChatIdle: vi.fn(async (_model: string, _signal?: AbortSignal): Promise<void> => {}),
}));
vi.mock("../providers/resolve-provider-context.js", () => ({
  resolveProviderContext: vi.fn(async () => mocks.ctx),
}));
vi.mock("../local-runtimes/residency.js", () => ({
  isModelResident: mocks.isModelResident,
  isServingChat: mocks.isServingChat,
  warmModel: mocks.warmModel,
  dispatchNumCtx: mocks.dispatchNumCtx,
  whenChatIdle: mocks.whenChatIdle,
  MODEL_KEEP_ALIVE: "30m",
  DISPATCH_MODEL_MAX_BYTES: 6e9,
}));

// The codex client is lazily imported by the branch under test, so the mock
// factory runs at first classify call. Capture the exact params handed to
// streamCodexResponse — the signal + effort assertions below read them back.
const codexMock = vi.hoisted(() => ({ streamCodexResponse: vi.fn() }));
vi.mock("../codex-client/index.js", () => ({
  streamCodexResponse: codexMock.streamCodexResponse,
}));
const anthropicMock = vi.hoisted(() => ({ streamAnthropicResponse: vi.fn() }));
vi.mock("../anthropic-client/index.js", () => ({
  streamAnthropicResponse: anthropicMock.streamAnthropicResponse,
}));

// classifyYesNo lives in classify-conveniences.ts and reaches call sites via
// this re-export — importing it from here doubles as the seam's regression test.
import { classifyWithLLM, classifyYesNo, parseYesNoReason, resetClassifierBreakers } from "./classify-with-llm.js";
import { JUDGMENT_STREAMS, resolveProviderCall } from "./classify-with-llm-dispatch.js";
import { PROVIDER_IDS } from "../providers/provider-ids.js";
import { runWithJudgmentProvider } from "./judgment-provider-scope.js";
import { JUDGMENT_LIVENESS } from "../llm-dispatch/stream-liveness.js";
// Type-only: erased at runtime, so the vi.mock above stays the only thing
// this file loads from the codex client. Keeps the captured-params type
// honest against the real signature instead of a hand-written copy.
import type { streamCodexResponse } from "../codex-client/index.js";
type CodexCallParams = Parameters<typeof streamCodexResponse>[0];

// Pin the ollama base URL — with a trailing slash, deliberately — so the
// cold-skip tests can assert the exact NORMALIZED baseUrl handed to
// warmModel. Set at module top: getRuntimeConfig() caches on first call in
// this fork, and nothing reads it before the tests run.
process.env.LAX_OLLAMA_URL = "http://127.0.0.1:11434/";

describe("classify-with-llm model selection", () => {
  beforeEach(() => dispatchMock.mockClear());

  it("a review runs on the model doing the work, never the background model", async () => {
    // A judge must be at least as strong as the worker (2026-09-17: a 3B model
    // confirmed a shell ban the user never stated, and could not summarize).
    await classifyYesNo({ category: "test", role: "review", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000 });
    expect(dispatchMock.mock.calls[0][0]).toMatchObject({ provider: "xai", xaiModel: "grok-4.3" });
  });

  // A provider's declared fast tier is a model the account may not serve: a
  // ChatGPT plan refuses gpt-5.4-mini, and every routing classifier on Codex did
  // nothing (2026-10-23). Side work runs on the model the user is on.
  it("a routing call runs on the user's chat model too, never the provider's fast tier", async () => {
    await classifyYesNo({ category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000 });
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls[0][0]).toMatchObject({ provider: "xai", xaiModel: "grok-4.3" });
  });

  it("honors an explicit per-call model override", async () => {
    await classifyYesNo({
      category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000, model: "grok-code-fast-1",
    });
    expect(dispatchMock.mock.calls[0][0]).toMatchObject({ xaiModel: "grok-code-fast-1" });
  });
});

describe("classify-with-llm local cold-skip", () => {
  beforeEach(() => {
    dispatchMock.mockClear();
    // mockReset (not mockClear): restores the base `null` implementation and
    // drops any unconsumed mockResolvedValueOnce queued by a prior test.
    mocks.isModelResident.mockReset();
    mocks.warmModel.mockClear();
    mocks.ctx = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
  });
  afterEach(() => {
    mocks.ctx = { provider: "xai", apiKey: "k", model: "grok-4.3" };
  });

  it("model not resident → no dispatch, warm fired, instant timeout-style null", async () => {
    // Regression for the cold-start burn: first local call after idle spent
    // its whole 3s wallclock on a 16.5s model load and nulled out anyway.
    // Cold-skip must produce the SAME degrade (null → caller's regex verdict)
    // without a wire call, and warm the exact model it skipped at the exact
    // configured base (normalized — the pinned env URL has a trailing slash).
    mocks.isModelResident.mockResolvedValueOnce(false);
    const out = await classifyYesNo({
      category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000, model: "llama3.2:3b",
    });
    expect(out).toBeNull();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(mocks.warmModel).toHaveBeenCalledTimes(1);
    // The warm carries whatever context dispatchNumCtx decides for this model
    // (the same decision the real call makes), never a fixed size that could
    // reload a chat model the classifier fell back to.
    expect(mocks.dispatchNumCtx).toHaveBeenCalledWith("http://127.0.0.1:11434", "llama3.2:3b", undefined, expect.any(Number), undefined);
    expect(mocks.warmModel).toHaveBeenCalledWith("http://127.0.0.1:11434", "llama3.2:3b", undefined, 16_384);
  });

  it("a local review uses the chat model with its thinking pass off", async () => {
    // muse spent a review gate's whole budget thinking and returned nothing.
    mocks.isModelResident.mockResolvedValue(true);
    dispatchMock.mockResolvedValueOnce("YES");
    await classifyYesNo({ category: "test", role: "review", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000 });
    expect(dispatchMock.mock.calls[0][0]).toMatchObject({ provider: "ollama", ollamaModel: "qwen3.6:27b", think: false });
  });

  it("long-budget callers proceed even when cold — they can afford the load", async () => {
    // Compaction-class budgets (30s) fit a 16.5s cold load with room to
    // answer; they must keep getting a REAL verdict, exactly as before the
    // cold-skip existed. The budget gate short-circuits ahead of the probe,
    // so residency is never even consulted — no skip, no warm, no /api/ps.
    mocks.isModelResident.mockResolvedValue(false); // even a cold model must not trigger a skip
    dispatchMock.mockResolvedValueOnce("YES");
    const out = await classifyYesNo({
      category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 30_000, model: "llama3.2:3b",
    });
    expect(out).toBe(true);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(mocks.isModelResident).not.toHaveBeenCalled();
    expect(mocks.warmModel).not.toHaveBeenCalled();
  });

  it("residency unknown (null) → dispatch proceeds exactly as before", async () => {
    mocks.isModelResident.mockResolvedValueOnce(null);
    dispatchMock.mockResolvedValueOnce("YES");
    const out = await classifyYesNo({
      category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000, model: "llama3.2:3b",
    });
    expect(out).toBe(true);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls[0][0]).toMatchObject({ provider: "ollama", ollamaModel: "llama3.2:3b" });
    expect(mocks.warmModel).not.toHaveBeenCalled();
  });

  it("model resident → dispatch proceeds, no warm", async () => {
    mocks.isModelResident.mockResolvedValueOnce(true);
    dispatchMock.mockResolvedValueOnce("NO");
    const out = await classifyYesNo({
      category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000, model: "llama3.2:3b",
    });
    expect(out).toBe(false);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(mocks.warmModel).not.toHaveBeenCalled();
  });

  it("non-local providers never consult residency", async () => {
    mocks.ctx = { provider: "xai", apiKey: "k", model: "grok-4.3" };
    await classifyYesNo({ category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000 });
    expect(mocks.isModelResident).not.toHaveBeenCalled();
  });
});

describe("classify-with-llm local busy-skip", () => {
  beforeEach(() => {
    dispatchMock.mockClear();
    mocks.isModelResident.mockReset();
    mocks.warmModel.mockClear();
    mocks.isServingChat.mockReset();
    mocks.isServingChat.mockReturnValue(false);
    mocks.ctx = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
  });
  afterEach(() => {
    mocks.isServingChat.mockReturnValue(false);
    mocks.ctx = { provider: "xai", apiKey: "k", model: "grok-4.3" };
  });

  it("the model is serving a chat request → no dispatch, no probe, no warm, null", async () => {
    // 2026-10-14: 2-4s classifiers on the chat model queued behind 30s+
    // prefills and timed out, each leaving a dead request in the queue.
    mocks.isServingChat.mockImplementation((model) => model === "qwen3.6:27b");
    const out = await classifyYesNo({ category: "test", role: "review", systemPrompt: "s", userPrompt: "u", timeoutMs: 3000 });
    expect(out).toBeNull();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(mocks.isModelResident).not.toHaveBeenCalled();
    expect(mocks.warmModel).not.toHaveBeenCalled();
  });

  it("a long budget still runs on a busy model — it can wait its turn", async () => {
    mocks.isServingChat.mockReturnValue(true);
    dispatchMock.mockResolvedValueOnce("YES");
    const out = await classifyYesNo({ category: "test", role: "review", systemPrompt: "s", userPrompt: "u", timeoutMs: 30_000 });
    expect(out).toBe(true);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("a different busy model does not stop this one", async () => {
    mocks.isServingChat.mockImplementation((model) => model === "gpt-oss:120b");
    mocks.isModelResident.mockResolvedValueOnce(true);
    dispatchMock.mockResolvedValueOnce("NO");
    expect(await classifyYesNo({ category: "test", role: "review", systemPrompt: "s", userPrompt: "u", timeoutMs: 3000 })).toBe(false);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });
});

// A build's judgments had 10-20 s limits sized for hosted models; on a local
// model every one timed out or was skipped, and the build ran on its fixed
// rules without saying so (worker parity audit, gap 33).
describe("classify-with-llm build judgments on a local model", () => {
  const judge = (timeoutMs: number) => classifyWithLLM<string>({
    category: "test", role: "review", systemPrompt: "s", userPrompt: "u", timeoutMs, buildJudgment: true, parse: (r) => r.trim(),
  });
  beforeEach(() => {
    dispatchMock.mockReset();
    mocks.isModelResident.mockReset();
    mocks.warmModel.mockReset();
    mocks.whenChatIdle.mockClear();
    mocks.isServingChat.mockReset();
    mocks.isServingChat.mockReturnValue(false);
    mocks.ctx = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
  });
  afterEach(() => {
    mocks.isServingChat.mockReturnValue(false);
    mocks.ctx = { provider: "xai", apiKey: "k", model: "grok-4.3" };
  });

  it("waits for a busy model instead of skipping, then streams", async () => {
    mocks.isServingChat.mockReturnValue(true);
    mocks.isModelResident.mockResolvedValue(true);
    dispatchMock.mockResolvedValueOnce("PASS");
    expect(await judge(3000)).toBe("PASS");
    expect(mocks.whenChatIdle).toHaveBeenCalledWith("qwen3.6:27b", expect.any(AbortSignal));
    expect(dispatchMock.mock.calls[0][0]).toMatchObject({ liveness: JUDGMENT_LIVENESS, think: false });
  });

  it("loads a cold model and then asks, instead of skipping", async () => {
    mocks.isModelResident.mockResolvedValue(false);
    mocks.warmModel.mockResolvedValue(undefined);
    dispatchMock.mockResolvedValueOnce("PASS");
    expect(await judge(3000)).toBe("PASS");
    expect(mocks.warmModel).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("is not cut at the hosted limit: the stream decides", async () => {
    mocks.isModelResident.mockResolvedValue(true);
    dispatchMock.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r("LATE BUT ALIVE"), 120)));
    expect(await judge(20)).toBe("LATE BUT ALIVE");
  });

  it("on a hosted provider keeps its fixed limit and sends no liveness", async () => {
    mocks.ctx = { provider: "xai", apiKey: "k", model: "grok-4.3" };
    dispatchMock.mockResolvedValueOnce("PASS");
    expect(await judge(3000)).toBe("PASS");
    expect(dispatchMock.mock.calls[0][0]).not.toHaveProperty("liveness");
  });

  // The build's boss (auto-build/build-models.ts, worker-parity.md chunk 16).
  it("inside a build that named a boss, a judgment runs on the boss, not the default", async () => {
    mocks.ctx = { provider: "local", apiKey: "", model: "qwen3.6:27b" };
    dispatchMock.mockResolvedValueOnce("PASS");
    const boss = { provider: "xai", apiKey: "k", model: "grok-4.3" };
    expect(await runWithJudgmentProvider(async () => boss, () => judge(3000))).toBe("PASS");
    expect(dispatchMock.mock.calls[0][0]).toMatchObject({ provider: "xai", xaiModel: "grok-4.3" });
  });

  it("a boss that gives no answer back is reported to the build; one that answers badly is not", async () => {
    const boss = { provider: "xai", apiKey: "k", model: "grok-4.3" };
    const silent = vi.fn();
    dispatchMock.mockRejectedValueOnce(new Error("ECONNRESET"));
    expect(await runWithJudgmentProvider(async () => boss, () => judge(3000), silent)).toBeNull();
    expect(silent).toHaveBeenCalledWith(expect.objectContaining({ provider: "xai", model: "grok-4.3" }));
    silent.mockClear();
    dispatchMock.mockResolvedValueOnce("   ");
    await runWithJudgmentProvider(async () => boss, () => judge(3000), silent);
    expect(silent).toHaveBeenCalledTimes(1);
    silent.mockClear();
    resetClassifierBreakers();
    dispatchMock.mockResolvedValueOnce("an answer");
    const unparsed = await runWithJudgmentProvider(async () => boss, () => classifyWithLLM<string>({
      category: "test", role: "review", systemPrompt: "s", userPrompt: "u", timeoutMs: 3000, buildJudgment: true, parse: () => null,
    }), silent);
    expect(unparsed).toBeNull();
    expect(silent).not.toHaveBeenCalled();
  });

  it("a classifier that is not a build judgment keeps the default inside a build", async () => {
    mocks.ctx = { provider: "xai", apiKey: "k", model: "grok-4.3" };
    dispatchMock.mockResolvedValueOnce("x");
    const boss = { provider: "local", apiKey: "ollama", model: "boss:70b" };
    await runWithJudgmentProvider(async () => boss, () => classifyWithLLM<string>({
      category: "test", role: "review", systemPrompt: "s", userPrompt: "u", timeoutMs: 3000, parse: (r) => r.trim(),
    }));
    expect(dispatchMock.mock.calls[0][0]).toMatchObject({ provider: "xai" });
  });

  it("every provider has a decided row: local ones stream, hosted ones keep their limit", () => {
    expect(JUDGMENT_STREAMS).toEqual({
      ollama: true, local: true, anthropic: false, "anthropic-api": false, openai: false, xai: false, codex: false,
      gemini: false, "ollama-cloud": false, custom: false,
    });
  });
});

// A provider with no branch got no side call at all: no conversation summary,
// no memory written from a chat, no review. Gemini, Ollama's cloud and a custom
// endpoint were three such until 2026-12-30. Every provider is listed, so a new
// one fails here until it is routed.
describe("classify-with-llm reaches every provider", () => {
  const input = (provider: string) => ({
    provider, apiKey: "k", model: "m", systemPrompt: "s", userPrompt: "u", role: "review" as const,
    maxChars: 800, maxTokens: 400, timeoutMs: 30_000, defaultTimeoutMs: 8000,
    linkedSignal: new AbortController().signal, certifiedLocalTarget: undefined,
    logger: { debug() {}, info() {}, warn() {}, error() {} } as never,
  });

  it.each(PROVIDER_IDS)("%s is called, not skipped", async (provider) => {
    const routed = await resolveProviderCall(input(provider));
    expect(routed.kind).toBe("call");
    if (routed.kind === "call") await routed.promise.catch(() => null);
  });

  it.each(["gemini", "ollama-cloud", "custom"] as const)("%s goes to dispatch on the model given", async (provider) => {
    dispatchMock.mockClear();
    const routed = await resolveProviderCall(input(provider));
    expect(routed.kind === "call" && await routed.promise).toBe("NO — not a give-up");
    expect(dispatchMock.mock.calls[0][0]).toMatchObject({ provider, model: "m", maxTokens: 400, timeoutMs: 30_000 });
  });

  it("a provider nobody has routed is skipped", async () => {
    expect((await resolveProviderCall(input("not-a-provider"))).kind).toBe("skip");
  });
});

describe("classify-with-llm codex branch", () => {
  const yieldText = (delta: string) => (async function* () {
    yield { type: "text", delta };
    yield { type: "done", stopReason: "completed" };
  })();
  const parse = (raw: string) => raw.trim();

  beforeEach(() => {
    codexMock.streamCodexResponse.mockReset();
    mocks.ctx = { provider: "codex", apiKey: "tok", model: "gpt-5.5" };
  });
  afterEach(() => {
    mocks.ctx = { provider: "xai", apiKey: "k", model: "grok-4.3" };
  });

  it("timeout budget aborts the signal handed to the codex stream", async () => {
    // Regression for the orphaned-stream quota burn: a classifier whose
    // budget expired used to leave its codex stream running to completion
    // (no signal was passed), so every `wallclock timeout (provider=codex)`
    // still billed a full reasoning pass. The stream below never yields
    // until it observes an abort — the hung-upstream case the budget exists
    // for. Path exercised: the abort timer (registered before the wallclock
    // timer, same delay) fires first, the stream rejects with AbortError, and
    // the wrapper returns null via its catch path. The wallclock sentinel is
    // reached only when a stream ignores the abort — by then that same timer
    // has already aborted this signal.
    codexMock.streamCodexResponse.mockImplementationOnce((params: CodexCallParams) =>
      (async function* () {
        const signal = params.signal;
        if (!signal) return;
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new DOMException("aborted", "AbortError");
      })(),
    );
    const out = await classifyWithLLM({
      category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 40, parse,
    });
    expect(out).toBeNull();
    expect(codexMock.streamCodexResponse).toHaveBeenCalledTimes(1);
    const params: CodexCallParams = codexMock.streamCodexResponse.mock.calls[0][0];
    expect(params.signal).toBeInstanceOf(AbortSignal);
    expect(params.signal?.aborted).toBe(true);
  });

  it("a codex stream that closed before the reply finished is no verdict", async () => {
    // What the real client does when its stream is cut (the abort above, a
    // dropped connection): it yields the text that had arrived and ends with
    // no stop reason. That text used to be parsed as the verdict, and a
    // compaction's half summary was saved over the history it summarized.
    codexMock.streamCodexResponse.mockImplementationOnce(() => (async function* () {
      yield { type: "text", delta: "YES, the user asked for" };
      yield { type: "done" };
    })());
    const out = await classifyWithLLM({
      category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000, parse,
    });
    expect(out).toBeNull();
  });

  it("a routing call runs the chat model at low effort", async () => {
    // A yes/no verdict inside a seconds-long budget: the client's chat default
    // "medium" is a reasoning pass for nothing — and the latency that pushed
    // calls past the wallclock to begin with.
    codexMock.streamCodexResponse.mockImplementationOnce(() => yieldText("NO"));
    const out = await classifyWithLLM({
      category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000, parse,
    });
    expect(out).toBe("NO");
    const params: CodexCallParams = codexMock.streamCodexResponse.mock.calls[0][0];
    expect(params.model).toBe("gpt-5.5");
    expect(params.reasoningEffort).toBe("low");
  });

  it("a budget at the 8000ms default still runs at low effort", async () => {
    // Every evidenced codex wallclock timeout ran on a budget <= the 8000ms
    // DEFAULT_TIMEOUT_MS; the boundary itself must stay on the fast path.
    codexMock.streamCodexResponse.mockImplementationOnce(() => yieldText("NO"));
    await classifyWithLLM({ category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 8000, parse });
    const params: CodexCallParams = codexMock.streamCodexResponse.mock.calls[0][0];
    expect(params.reasoningEffort).toBe("low");
  });

  it("a long budget keeps the client's default effort on a routing call", async () => {
    // Long-budget callers pass no tier but bought the time for a considered
    // answer (scenario-judge 20s, compaction 30s — whose summary is persisted
    // over history). Budget is the only signal they give; honor it.
    codexMock.streamCodexResponse.mockImplementationOnce(() => yieldText("YES"));
    await classifyWithLLM({ category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 20_000, parse });
    const params: CodexCallParams = codexMock.streamCodexResponse.mock.calls[0][0];
    expect(params.model).toBe("gpt-5.5");
    expect(params.reasoningEffort).toBeUndefined();
  });

  it("a review keeps the chat model and its effort untouched", async () => {
    // "active" is opted into BECAUSE output quality matters (probe authoring,
    // done-claim audit). The classifier must not quietly downgrade it.
    codexMock.streamCodexResponse.mockImplementationOnce(() => yieldText("YES"));
    const out = await classifyWithLLM({
      category: "test", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000, parse, role: "review",
    });
    expect(out).toBe("YES");
    const params: CodexCallParams = codexMock.streamCodexResponse.mock.calls[0][0];
    expect(params.model).toBe("gpt-5.5");
    expect(params.reasoningEffort).toBeUndefined();
  });
});

describe("classify-with-llm anthropic leg — half a reply is no verdict", () => {
  const classify = () => classifyWithLLM({
    category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000, parse: (raw: string) => raw.trim(),
  });
  const reply = (delta: string, stopReason?: string) => (async function* () {
    yield { type: "text", delta };
    yield { type: "done", stopReason };
  })();

  beforeEach(() => {
    anthropicMock.streamAnthropicResponse.mockReset();
    // The API-key entry: it carries its own key, so no sign-in is looked up.
    mocks.ctx = { provider: "anthropic-api", apiKey: "sk-ant-api-test", model: "claude-opus-5-5" };
  });
  afterEach(() => {
    mocks.ctx = { provider: "xai", apiKey: "k", model: "grok-4.3" };
  });

  it("a stream that closed before the reply finished is no verdict", async () => {
    anthropicMock.streamAnthropicResponse.mockImplementationOnce(() => reply("YES, the user asked for"));
    expect(await classify()).toBeNull();
    expect(anthropicMock.streamAnthropicResponse).toHaveBeenCalledTimes(1);
  });

  it("the same stream ended by the API is one", async () => {
    anthropicMock.streamAnthropicResponse.mockImplementationOnce(() => reply("YES", "end_turn"));
    expect(await classify()).toBe("YES");
  });
});

describe("classify-with-llm providerOverride — the one explicit cross-provider caller", () => {
  const yieldText = (delta: string) => (async function* () {
    yield { type: "text", delta };
    yield { type: "done", stopReason: "completed" };
  })();
  const parse = (raw: string) => raw.trim();
  const resolveProviderContextSpy = vi.fn();

  beforeEach(async () => {
    codexMock.streamCodexResponse.mockReset();
    mocks.ctx = { provider: "xai", apiKey: "k", model: "grok-4.3" }; // the active chat provider — must be ignored
    const { resolveProviderContext } = await import("../providers/resolve-provider-context.js");
    resolveProviderContextSpy.mockClear();
    vi.mocked(resolveProviderContext).mockImplementation(async () => {
      resolveProviderContextSpy();
      return mocks.ctx;
    });
  });

  it("routes to the override's provider/model, never touching resolveProviderContext", async () => {
    codexMock.streamCodexResponse.mockImplementationOnce(() => yieldText("YES"));
    const out = await classifyWithLLM({
      category: "test", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000, parse,
      role: "review",
      providerOverride: { provider: "codex", apiKey: "override-key", model: "gpt-6-astra" },
    });
    expect(out).toBe("YES");
    expect(resolveProviderContextSpy).not.toHaveBeenCalled();
    const params: CodexCallParams = codexMock.streamCodexResponse.mock.calls[0][0];
    expect(params.token).toBe("override-key");
    expect(params.model).toBe("gpt-6-astra");
  });

  it("every existing caller (no override) is byte-for-byte unchanged", async () => {
    // Regression guard for the additive-only claim: omitting providerOverride
    // must still resolve through resolveProviderContext exactly as before.
    dispatchMock.mockResolvedValueOnce("NO — not a give-up");
    await classifyYesNo({ category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000 });
    expect(resolveProviderContextSpy).toHaveBeenCalledTimes(1);
  });
});

describe("parseYesNoReason", () => {
  it("splits verdict from reason across common separators", () => {
    expect(parseYesNoReason("YES — the build is broken")).toEqual({ verdict: true, reason: "the build is broken" });
    expect(parseYesNoReason("NO. it holds up fine")).toEqual({ verdict: false, reason: "it holds up fine" });
    expect(parseYesNoReason("yes: missing a test")).toEqual({ verdict: true, reason: "missing a test" });
    expect(parseYesNoReason("No - nothing wrong")).toEqual({ verdict: false, reason: "nothing wrong" });
  });

  it("captures the verdict even with no reason", () => {
    expect(parseYesNoReason("NO")).toEqual({ verdict: false, reason: "" });
    expect(parseYesNoReason("  YES  ")).toEqual({ verdict: true, reason: "" });
  });

  it("collapses whitespace and caps the reason length", () => {
    expect(parseYesNoReason("YES   the   reason\n has  gaps")).toEqual({ verdict: true, reason: "the reason has gaps" });
    const long = "YES " + "x".repeat(400);
    expect(parseYesNoReason(long)!.reason.length).toBe(240);
  });

  it("returns null when the reply does not start with a verdict", () => {
    expect(parseYesNoReason("maybe, not sure")).toBeNull();
    expect(parseYesNoReason("")).toBeNull();
    expect(parseYesNoReason("the answer is YES")).toBeNull(); // verdict must lead
  });
});

// Live 2026-09-16, the tail of ONE local op: oracle-probe burned its full 40s
// wallclock, spec-audit returned empty, regression-audit returned empty — three
// gates, ~76s, three "gate is a no-op for this op" log lines. Each gate
// rediscovers an unreachable classifier by paying its own budget, and nothing
// remembers that the previous one just failed the same way.
describe("classify-with-llm breaker — a classifier that cannot answer stops costing the turn", () => {
  beforeEach(() => { resetClassifierBreakers(); dispatchMock.mockClear(); });
  afterEach(() => resetClassifierBreakers());

  const ask = () => classifyYesNo({ category: "test", role: "routing", systemPrompt: "s", userPrompt: "u", timeoutMs: 2000 });

  it("stops calling after three no-verdict replies, and keeps returning null", async () => {
    dispatchMock.mockResolvedValue("");
    for (let i = 0; i < 3; i++) expect(await ask()).toBeNull();
    expect(dispatchMock).toHaveBeenCalledTimes(3);

    // The 4th and 5th callers are the ones that used to each pay a full budget
    // to learn what the first three already established.
    expect(await ask()).toBeNull();
    expect(await ask()).toBeNull();
    expect(dispatchMock, "breaker open — no further provider calls").toHaveBeenCalledTimes(3);
  });

  it("a thrown call counts the same as an empty one", async () => {
    dispatchMock.mockRejectedValue(new Error("aborted due to timeout"));
    for (let i = 0; i < 3; i++) await ask();
    await ask();
    expect(dispatchMock).toHaveBeenCalledTimes(3);
  });

  it("one success clears it — a recovered classifier is used again immediately", async () => {
    dispatchMock.mockResolvedValue("");
    await ask(); await ask();
    dispatchMock.mockResolvedValue("NO — not a give-up");
    expect(await ask()).not.toBeNull();

    dispatchMock.mockResolvedValue("");
    for (let i = 0; i < 3; i++) await ask();
    expect(dispatchMock, "the two pre-success failures must not carry over").toHaveBeenCalledTimes(6);
  });

  it("re-probes once the cooldown elapses instead of staying open forever", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      dispatchMock.mockResolvedValue("");
      for (let i = 0; i < 3; i++) await ask();
      await ask();
      expect(dispatchMock).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(61_000);
      dispatchMock.mockResolvedValue("NO — back online");
      expect(await ask(), "the re-probe must be allowed through").not.toBeNull();
      expect(dispatchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

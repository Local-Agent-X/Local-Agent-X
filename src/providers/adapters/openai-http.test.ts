// Wire-level structured output on the OpenAI-compat adapter: buildParams
// emits `response_format: json_schema` only when the caller asked for it,
// and the param-rejection self-heal drops it (and only it) when a 400 names
// the param — same single-knob retry contract as tools/reasoning_effort/
// temperature. Unrelated errors must still propagate as error chunks.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { OpenAIHttpAdapter } from "./openai-http.js";
import {
  isResponseFormatRejection,
  isMaxTokensRejection,
  isStreamOptionsRejection,
} from "./openai-param-rejections.js";
import { markParamUnsupported } from "../types.js";
import { STREAM_CLOSED_STOP, type ProviderRequest, type StreamChunk } from "../adapter/types.js";

const createMock = vi.fn();
const clientOptions = vi.fn();

// The OpenAI SDK is mocked at the client boundary so the tests assert the
// exact create() params without any network.
vi.mock("openai", () => ({
  default: class {
    constructor(opts: unknown) { clientOptions(opts); }
    chat = { completions: { create: createMock } };
  },
}));

// The learned param-unsupported store persists to ~/.lax — mock it so tests
// are hermetic and mark* calls are observable.
vi.mock("../types.js", () => ({
  hasNoToolSupport: vi.fn(() => false),
  markNoToolSupport: vi.fn(),
  hasParamUnsupported: vi.fn(() => false),
  markParamUnsupported: vi.fn(),
}));

function fakeStream() {
  return {
    controller: { abort: vi.fn() },
    async *[Symbol.asyncIterator]() {
      yield { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] };
    },
  };
}

function baseReq(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    apiKey: "sk-test",
    model: "gpt-4o-mini",
    systemPrompt: "sys",
    messages: [{ role: "user", content: "ping" }],
    tools: [],
    ...overrides,
  };
}

// A VALID strict schema — strict mode requires `required` covering every
// property and `additionalProperties: false`, or real OpenAI 400s on it.
const RESPONSE_FORMAT: NonNullable<ProviderRequest["responseFormat"]> = {
  type: "json_schema",
  name: "verdict",
  schema: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  },
  strict: true,
};

async function collect(req: ProviderRequest): Promise<StreamChunk[]> {
  const adapter = new OpenAIHttpAdapter();
  const chunks: StreamChunk[] = [];
  for await (const c of adapter.stream(req)) chunks.push(c);
  return chunks;
}

beforeEach(() => {
  createMock.mockReset();
  vi.mocked(markParamUnsupported).mockClear();
});

// One transient error used to cost up to 9 HTTP attempts: the SDK's own 2
// retries inside each of transport-retry's 3, and a 10-minute SDK timer
// beside the idle watchdog's, which an operator raising the watchdog could
// not lift.
describe("the client makes one attempt per call", () => {
  it("leaves retry to transport-retry and the clock to the idle watchdog", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    await collect(baseReq());
    expect(clientOptions).toHaveBeenLastCalledWith(expect.objectContaining({ maxRetries: 0, timeout: 2_147_483_647 }));
  });
});

// 2026-12-03: an empty stream that dropped read as a clean, empty end_turn,
// so the transport retry never re-sent it (transport-retry.ts invariant 7).
describe("a stream that ends before replying", () => {
  const streamOf = (chunks: unknown[]) => ({
    controller: { abort: vi.fn() },
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; },
  });

  it("with nothing and no finish_reason, is a closed stream", async () => {
    createMock.mockResolvedValueOnce(streamOf([]));
    expect((await collect(baseReq())).at(-1)).toMatchObject({ type: "done", stopReason: STREAM_CLOSED_STOP });
  });

  it("with a finish_reason and nothing else, is the model's own end", async () => {
    createMock.mockResolvedValueOnce(streamOf([{ choices: [{ delta: {}, finish_reason: "stop" }] }]));
    expect((await collect(baseReq())).at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
  });

  it("with text and no finish_reason, keeps end_turn: the text is the reply", async () => {
    createMock.mockResolvedValueOnce(streamOf([{ choices: [{ delta: { content: "hi" } }] }]));
    expect((await collect(baseReq())).at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });
});

// Every OpenAI-compatible endpoint streams a step's tool calls in pieces, and
// only a piece's `index` says which call it belongs to.
describe("several tool calls streamed in one step", () => {
  interface Piece { index: number; id?: string; function: { name?: string; arguments: string } }

  const open = (index: number, id: string, name: string, args = ""): Piece => ({ index, id, function: { name, arguments: args } });
  const more = (index: number, args: string): Piece => ({ index, function: { arguments: args } });

  /** What the caller gets from a step whose pieces arrive grouped into these chunks. */
  async function stepOf(chunksOfPieces: Piece[][]) {
    createMock.mockResolvedValueOnce({
      controller: { abort: vi.fn() },
      async *[Symbol.asyncIterator]() {
        for (const tool_calls of chunksOfPieces) yield { choices: [{ delta: { tool_calls } }] };
        yield { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
      },
    });
    const chunks = await collect(baseReq());
    return {
      calls: chunks.flatMap((c) => (c.type === "tool_call" ? [{ id: c.id, name: c.name, args: JSON.parse(c.arguments) as unknown }] : [])),
      writing: chunks.flatMap((c) => (c.type === "tool_input" ? [c.name] : [])),
      last: chunks.at(-1),
    };
  }

  const READ = { id: "call_a", name: "read", args: { path: "a.ts" } };
  const GREP = { id: "call_b", name: "grep", args: { pattern: "todo" } };
  const LIST = { id: "call_c", name: "list", args: { dir: "src" } };

  it("two calls whose argument pieces interleave each keep their own id, name and arguments", async () => {
    const step = await stepOf([
      [open(0, "call_a", "read")],
      [open(1, "call_b", "grep")],
      [more(0, '{"path":')],
      [more(1, '{"pattern":')],
      [more(0, '"a.ts"}')],
      [more(1, '"todo"}')],
    ]);
    expect(step.calls).toEqual([READ, GREP]);
    expect(step.writing).toEqual(["read", "grep", "read", "grep"]);
    expect(step.last).toMatchObject({ type: "done", stopReason: "tool_calls" });
  });

  it("three calls, with pieces of different calls in one chunk", async () => {
    const step = await stepOf([
      [open(0, "call_a", "read", '{"path":'), open(1, "call_b", "grep", '{"pattern":')],
      [open(2, "call_c", "list", '{"dir":'), more(0, '"a.ts"}')],
      [more(2, '"src"}'), more(1, '"todo"}')],
    ]);
    expect(step.calls).toEqual([READ, GREP, LIST]);
  });

  it("a second call that starts and finishes before the first has finished", async () => {
    const step = await stepOf([
      [open(0, "call_a", "read", '{"path":')],
      [open(1, "call_b", "grep", '{"pattern":"todo"}')],
      [more(0, '"a.ts"}')],
    ]);
    expect(step.calls).toEqual([READ, GREP]);
  });

  it("a server that sends each call whole in one chunk", async () => {
    const step = await stepOf([
      [open(0, "call_a", "read", '{"path":"a.ts"}')],
      [open(1, "call_b", "grep", '{"pattern":"todo"}')],
    ]);
    expect(step.calls).toEqual([READ, GREP]);
  });

  it("indexes that start at 1 and skip a number yield only the calls the server sent", async () => {
    const step = await stepOf([
      [open(1, "call_a", "read")],
      [open(3, "call_b", "grep")],
      [more(1, '{"path":"a.ts"}')],
      [more(3, '{"pattern":"todo"}')],
    ]);
    expect(step.calls).toEqual([READ, GREP]);
  });
});

describe("buildParams response_format emission", () => {
  it("emits the OpenAI json_schema wire shape when req.responseFormat is set", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    await collect(baseReq({ responseFormat: RESPONSE_FORMAT }));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0][0].response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "verdict", schema: RESPONSE_FORMAT.schema, strict: true },
    });
  });

  it("omits strict from the wire shape when the caller leaves it unset", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    const { strict: _strict, ...noStrict } = RESPONSE_FORMAT;
    await collect(baseReq({ responseFormat: noStrict }));
    expect(createMock.mock.calls[0][0].response_format.json_schema).toEqual({
      name: "verdict",
      schema: RESPONSE_FORMAT.schema,
    });
  });

  it("omits response_format entirely when req.responseFormat is absent", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    await collect(baseReq());
    expect(createMock).toHaveBeenCalledTimes(1);
    expect("response_format" in createMock.mock.calls[0][0]).toBe(false);
  });
});

describe("response_format 400 self-heal", () => {
  it("unsupported-phrasing 400: drops response_format (and only it), marks the param, retries once", async () => {
    createMock
      .mockRejectedValueOnce(new Error("400 Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model"))
      .mockResolvedValueOnce(fakeStream());
    const chunks = await collect(baseReq({ responseFormat: RESPONSE_FORMAT }));

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock.mock.calls[0][0].response_format).toBeDefined();
    const retryParams = createMock.mock.calls[1][0];
    expect("response_format" in retryParams).toBe(false);
    // The other knobs stay exactly as the first call sent them.
    expect(retryParams.tools).toEqual(createMock.mock.calls[0][0].tools);
    expect(retryParams.temperature).toBe(createMock.mock.calls[0][0].temperature);
    expect(vi.mocked(markParamUnsupported)).toHaveBeenCalledWith(undefined, "gpt-4o-mini", "response_format");
    expect(chunks).toContainEqual({ type: "text", delta: "ok" });
  });

  it("schema-validation 400 propagates: no heal, no mark — a bad schema is a caller bug", async () => {
    const schemaError =
      "400 Invalid schema for response_format 'verdict': In context=(), 'additionalProperties' is required to be supplied and to be false.";
    createMock.mockRejectedValueOnce(new Error(schemaError));
    const chunks = await collect(baseReq({ responseFormat: RESPONSE_FORMAT }));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(chunks[0]).toMatchObject({ type: "error", message: schemaError });
    expect(vi.mocked(markParamUnsupported)).not.toHaveBeenCalled();
  });

  it("invalid response_format field 400 also propagates without healing", async () => {
    const fieldError = "400 Invalid 'response_format.json_schema.name': string does not match pattern.";
    createMock.mockRejectedValueOnce(new Error(fieldError));
    const chunks = await collect(baseReq({ responseFormat: RESPONSE_FORMAT }));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(chunks[0]).toMatchObject({ type: "error", message: fieldError });
    expect(vi.mocked(markParamUnsupported)).not.toHaveBeenCalled();
  });

  it("does NOT self-heal when we never sent response_format — the error propagates", async () => {
    createMock.mockRejectedValueOnce(new Error("400 response_format is not supported"));
    const chunks = await collect(baseReq());
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(chunks[0]).toMatchObject({ type: "error" });
    expect(vi.mocked(markParamUnsupported)).not.toHaveBeenCalled();
  });

  it("an unrelated 400 with response_format sent still propagates untouched", async () => {
    createMock.mockRejectedValueOnce(new Error("400 context length exceeded"));
    const chunks = await collect(baseReq({ responseFormat: RESPONSE_FORMAT }));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(chunks[0]).toMatchObject({ type: "error", message: "400 context length exceeded" });
  });
});

// The cap is decided once, in canonical-loop/adapters/openai-compat/local-cap.ts
// (local runaway default included); the transport sends it exactly as given.
describe("buildParams max_tokens: sent exactly as the caller decided", () => {
  it("no req.maxTokens → no cap, even on a loopback or private-range baseURL", async () => {
    for (const baseURL of ["http://127.0.0.1:11434/v1", "http://192.168.1.50:8000/v1"]) {
      createMock.mockResolvedValueOnce(fakeStream());
      await collect(baseReq({ baseURL }));
      expect("max_tokens" in createMock.mock.calls.at(-1)![0]).toBe(false);
    }
  });

  it("req.maxTokens goes on the wire for a local endpoint", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    await collect(baseReq({ baseURL: "http://127.0.0.1:11434/v1", maxTokens: 512 }));
    expect(createMock.mock.calls[0][0].max_tokens).toBe(512);
  });

  it("explicit req.maxTokens is honored on cloud endpoints too", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    await collect(baseReq({ baseURL: "https://api.llm-cloud.example/v1", maxTokens: 900 }));
    expect(createMock.mock.calls[0][0].max_tokens).toBe(900);
  });

  it("cloud endpoints get NO default cap — the param is absent", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    await collect(baseReq({ baseURL: "https://api.llm-cloud.example/v1" }));
    expect("max_tokens" in createMock.mock.calls[0][0]).toBe(false);
  });
});

describe("max_tokens 400 self-heal", () => {
  it("unsupported-phrasing 400: drops max_tokens (and only it), marks the param, retries once", async () => {
    createMock
      .mockRejectedValueOnce(
        new Error("400 Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."),
      )
      .mockResolvedValueOnce(fakeStream());
    const chunks = await collect(baseReq({ baseURL: "http://127.0.0.1:11434/v1", maxTokens: 16_384 }));

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock.mock.calls[0][0].max_tokens).toBe(16_384);
    const retryParams = createMock.mock.calls[1][0];
    expect("max_tokens" in retryParams).toBe(false);
    expect(retryParams.temperature).toBe(createMock.mock.calls[0][0].temperature);
    expect(vi.mocked(markParamUnsupported)).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/v1", "gpt-4o-mini", "max_tokens",
    );
    expect(chunks).toContainEqual({ type: "text", delta: "ok" });
  });

  it("VALUE 400 (too large) propagates: no heal, no mark — that's a sizing problem", async () => {
    const valueError = "400 max_tokens is too large: 16384. This model supports at most 8192 completion tokens.";
    createMock.mockRejectedValueOnce(new Error(valueError));
    const chunks = await collect(baseReq({ baseURL: "http://127.0.0.1:11434/v1", maxTokens: 16_384 }));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(chunks[0]).toMatchObject({ type: "error", message: valueError });
    expect(vi.mocked(markParamUnsupported)).not.toHaveBeenCalled();
  });

  it("does NOT self-heal when we never sent max_tokens — the error propagates", async () => {
    createMock.mockRejectedValueOnce(new Error("400 max_tokens is not supported"));
    const chunks = await collect(baseReq({ baseURL: "https://api.llm-cloud.example/v1" }));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(chunks[0]).toMatchObject({ type: "error" });
    expect(vi.mocked(markParamUnsupported)).not.toHaveBeenCalled();
  });
});

describe("isMaxTokensRejection", () => {
  it("matches UNSUPPORTED phrasing only", () => {
    expect(isMaxTokensRejection("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.")).toBe(true);
    expect(isMaxTokensRejection("does not support parameter max_tokens")).toBe(true);
    expect(isMaxTokensRejection("max_tokens is not supported")).toBe(true);
  });

  it("does NOT match value errors or unrelated messages", () => {
    expect(isMaxTokensRejection("max_tokens is too large: 16384. This model supports at most 8192 completion tokens.")).toBe(false);
    expect(isMaxTokensRejection("This model's maximum context length is 8192 tokens. However, you requested 20000 tokens.")).toBe(false);
    expect(isMaxTokensRejection("rate limit exceeded")).toBe(false);
    expect(isMaxTokensRejection(undefined)).toBe(false);
  });
});

describe("isResponseFormatRejection", () => {
  it("matches UNSUPPORTED phrasing in either casing style", () => {
    expect(isResponseFormatRejection("does not support parameter response_format")).toBe(true);
    expect(isResponseFormatRejection("does not support responseFormat")).toBe(true);
    expect(isResponseFormatRejection("Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model")).toBe(true);
    expect(isResponseFormatRejection("Unsupported parameter: 'response_format'")).toBe(true);
  });

  it("does NOT match schema-validation errors that merely name the param", () => {
    expect(isResponseFormatRejection("Invalid schema for response_format 'verdict': 'additionalProperties' is required to be supplied and to be false")).toBe(false);
    expect(isResponseFormatRejection("Invalid 'response_format.json_schema.name': string does not match pattern")).toBe(false);
    expect(isResponseFormatRejection("rate limit exceeded")).toBe(false);
    expect(isResponseFormatRejection(undefined)).toBe(false);
  });
});

// Ollama's /v1 forces top_p 1.0 when a request omits it; a request that
// carries a profile's top_p / presence_penalty puts them on the wire, and one
// that does not (every cloud call) sends neither.
describe("sampling on the wire", () => {
  it("sends top_p and presence_penalty when the request carries them, and nothing otherwise", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    await collect(baseReq({ baseURL: "http://127.0.0.1:11434/v1", model: "qwen3.6:27b", temperature: 0.6, topP: 0.95, presencePenalty: 0 }));
    expect(createMock.mock.calls[0][0]).toMatchObject({ temperature: 0.6, top_p: 0.95, presence_penalty: 0 });
    createMock.mockResolvedValueOnce(fakeStream());
    await collect(baseReq({ baseURL: "http://127.0.0.1:11434/v1", model: "qwen3.6:27b" }));
    expect("top_p" in createMock.mock.calls[1][0]).toBe(false);
    expect("presence_penalty" in createMock.mock.calls[1][0]).toBe(false);
  });
});

// Usage reporting is requested from EVERY endpoint, not only known cloud
// ones: local runs recorded zero tokens for months because the param was
// withheld from Ollama, which honours it. A strict server that 400s on it
// gets the same single-knob self-heal as the other params.
describe("stream usage plumbing", () => {
  function usageStream() {
    return {
      controller: { abort: vi.fn() },
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] };
        yield { choices: [], usage: { prompt_tokens: 120, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 100 } } };
      },
    };
  }

  it("requests stream_options.include_usage from a local endpoint, and reports the body it sent", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    const tools = [{ name: "read_file", description: "r", parameters: { type: "object" } }] as unknown as ProviderRequest["tools"];
    const chunks = await collect(baseReq({ baseURL: "http://127.0.0.1:11434/v1", model: "llama3:8b", tools, maxTokens: 16_384 }));
    expect(createMock.mock.calls[0][0].stream_options).toEqual({ include_usage: true });
    const sent = chunks.find((c) => c.type === "request_sent") as { type: "request_sent"; params: Record<string, unknown> };
    expect(sent.params).toMatchObject({ model: "llama3:8b", stream_options: { include_usage: true }, temperature: 0.7, max_tokens: 16_384, tools: ["read_file"] });
    expect("messages" in sent.params).toBe(false);
    // A local endpoint is sent the depth for every model, whatever its name
    // (openai-param-support.ts): the runtime says what it takes by accepting
    // it or by 400-ing it once, and the trace shows what went on the wire.
    expect(sent.params.reasoning_effort).toBe("medium");
  });

  it("and from an unknown endpoint too", async () => {
    createMock.mockResolvedValueOnce(fakeStream());
    await collect(baseReq({ baseURL: "https://llm.example.internal/v1" }));
    expect(createMock.mock.calls[0][0].stream_options).toEqual({ include_usage: true });
  });

  it("a 400 naming stream_options drops it (and only it), marks the param, retries once", async () => {
    createMock
      .mockRejectedValueOnce(new Error("400 Unsupported parameter: 'stream_options' is not supported with this server"))
      .mockResolvedValueOnce(fakeStream());
    const chunks = await collect(baseReq({ baseURL: "http://127.0.0.1:1234/v1", model: "local-strict", maxTokens: 16_384 }));
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock.mock.calls[0][0].stream_options).toBeDefined();
    const retryParams = createMock.mock.calls[1][0];
    expect("stream_options" in retryParams).toBe(false);
    expect(retryParams.max_tokens).toBe(createMock.mock.calls[0][0].max_tokens);
    expect(retryParams.temperature).toBe(createMock.mock.calls[0][0].temperature);
    expect(vi.mocked(markParamUnsupported)).toHaveBeenCalledWith("http://127.0.0.1:1234/v1", "local-strict", "stream_options");
    // The reported body is the RETRY's — what the server accepted.
    const sent = chunks.find((c) => c.type === "request_sent") as { type: "request_sent"; params: Record<string, unknown> };
    expect("stream_options" in sent.params).toBe(false);
    expect(sent.params.max_tokens).toBe(retryParams.max_tokens);
  });

  it("carries cached_tokens on the usage chunk and time-to-first-token on done", async () => {
    createMock.mockResolvedValueOnce(usageStream());
    const chunks = await collect(baseReq({ baseURL: "http://127.0.0.1:11434/v1", model: "qwen3:8b" }));
    expect(chunks.find((c) => c.type === "usage")).toEqual({ type: "usage", promptTokens: 120, completionTokens: 7, cachedTokens: 100 });
    const done = chunks.find((c) => c.type === "done") as { type: "done"; firstTokenMs?: number };
    expect(typeof done.firstTokenMs).toBe("number");
    expect(done.firstTokenMs).toBeGreaterThanOrEqual(0);
  });

  it("isStreamOptionsRejection matches unsupported phrasing only", () => {
    expect(isStreamOptionsRejection("Unsupported parameter: 'stream_options'")).toBe(true);
    expect(isStreamOptionsRejection("stream_options is not supported")).toBe(true);
    expect(isStreamOptionsRejection("does not support parameter stream_options")).toBe(true);
    expect(isStreamOptionsRejection("unknown field stream_options")).toBe(true);
    expect(isStreamOptionsRejection("stream_options.include_usage must be a boolean")).toBe(false);
    expect(isStreamOptionsRejection("rate limit exceeded")).toBe(false);
    expect(isStreamOptionsRejection(undefined)).toBe(false);
  });
});

// Every provider's refused request reaches the canonical error event with what
// the reply said: its HTTP status, the wait it asked for, its error code.
//
// The retry seam (canonical-loop/adapters/transport-retry.ts) classifies an
// error by its status first, and a later change can honour the provider's
// wait; both need every wire to put those on its error event, not only the
// one a bug showed up on (AGENTS.md: a model-path change lands for every
// provider). So every provider is listed here with the file that opens its
// HTTP request, a new provider fails until it has a row, and each wire is
// driven with a stubbed 429 (Retry-After: 7) and a 503 / 529.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PROVIDER_IDS, type ProviderId } from "./provider-ids.js";
import type { ProviderErrorFields } from "../provider-error.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Each wire, and the file where its reply is read. */
const WIRES = {
  "anthropic-http": "anthropic-client/stream-api.ts",
  codex: "codex-client/fetch-once.ts",
  "openai-http": "providers/adapters/openai-http.ts",
  "ollama-native": "providers/adapters/ollama-native.ts",
  "gemini-native": "canonical-loop/adapters/gemini-native-transport.ts",
} as const;
type Wire = keyof typeof WIRES;

/**
 * Which wire serves each provider. What a wire cannot report is said in its
 * file: the hidden Claude CLI proxy has no reply to read (anthropic-transport.ts),
 * Ollama's body carries no error code (ollama-native.ts), Google sends its wait
 * in the body, not a header (gemini-native-transport.ts).
 */
const PROVIDER_WIRES: Record<ProviderId, Wire[]> = {
  codex: ["codex"],
  xai: ["openai-http"],
  openai: ["openai-http"],
  anthropic: ["anthropic-http"],
  "anthropic-api": ["anthropic-http"],
  // A discovered Ollama runtime rides /api/chat; LM Studio, vLLM, llama.cpp ride /v1.
  local: ["ollama-native", "openai-http"],
  "ollama-cloud": ["openai-http"],
  gemini: ["gemini-native"],
  cerebras: ["openai-http"],
  custom: ["openai-http"],
};

type ErrorEvent = { type: "error"; message: string } & ProviderErrorFields;

const previousDataDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "provider-error-shape-"));
let fetchCalls = 0;
let reply: () => Response = () => new Response("unset", { status: 500 });

beforeAll(() => { process.env.LAX_DATA_DIR = dataDir; });
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const signal = () => new AbortController().signal;
const transportReq = () => ({
  model: "test-model", systemPrompt: "sys", messages: [{ role: "user" as const, content: "hi" }], tools: [], signal: signal(),
});
const providerReq = (baseURL: string) => ({
  apiKey: "test-key", model: "test-model", baseURL, systemPrompt: "sys", messages: [{ role: "user" as const, content: "hi" }], tools: [],
});

/** Each wire's stream, opened the way its adapter opens it. */
const OPEN: Record<Wire, () => Promise<AsyncIterable<{ type: string }>>> = {
  "anthropic-http": async () => {
    const { defaultAnthropicTransport } = await import("../canonical-loop/adapters/anthropic-transport.js");
    return defaultAnthropicTransport({ credential: "sk-ant-api03-test", source: "secrets-store" }).stream({ ...transportReq(), model: "claude-sonnet-4-6" });
  },
  codex: async () => {
    const { defaultCodexTransport } = await import("../canonical-loop/adapters/codex-transport.js");
    return defaultCodexTransport({ credential: "test-token", source: "oauth" }).stream(transportReq());
  },
  "openai-http": async () => {
    const { OpenAIHttpAdapter } = await import("./adapters/openai-http.js");
    return new OpenAIHttpAdapter().stream(providerReq("https://api.example.test/v1"));
  },
  "ollama-native": async () => {
    const { OllamaNativeAdapter } = await import("./adapters/ollama-native.js");
    return new OllamaNativeAdapter().stream({ ...providerReq("http://127.0.0.1:11434/v1"), apiKey: "ollama" });
  },
  "gemini-native": async () => {
    const { defaultGeminiNativeTransport } = await import("../canonical-loop/adapters/gemini-native-transport.js");
    return defaultGeminiNativeTransport().stream({ ...transportReq(), apiKey: "test-key" });
  },
};

/** Each wire's error body, as its provider writes one. */
const BODY: Record<Wire, (status: number) => string> = {
  "anthropic-http": (s) => JSON.stringify({ type: "error", error: { type: s === 429 ? "rate_limit_error" : "overloaded_error", message: "slow down" } }),
  codex: (s) => JSON.stringify({ error: { type: s === 429 ? "usage_limit_reached" : "server_error", message: "slow down" } }),
  "openai-http": (s) => JSON.stringify({ error: { code: s === 429 ? "rate_limit_exceeded" : "server_error", type: "requests", message: "slow down" } }),
  "ollama-native": () => JSON.stringify({ error: "server busy, please try again" }),
  "gemini-native": (s) => JSON.stringify({ error: { code: s, status: s === 429 ? "RESOURCE_EXHAUSTED" : "UNAVAILABLE", message: "slow down" } }),
};

/** The wire's stream run through the retry seam, as every adapter runs it:
 *  the error event it finally forwards, and how many requests it sent. */
async function refusedBy(wire: Wire, status: number, headers: Record<string, string>): Promise<{ event: ErrorEvent | undefined; calls: number }> {
  const { withTransportRetry } = await import("../canonical-loop/adapters/transport-retry.js");
  fetchCalls = 0;
  reply = () => new Response(BODY[wire](status), { status, headers: { "content-type": "application/json", ...headers } });
  vi.stubGlobal("fetch", vi.fn(async () => { fetchCalls++; return reply(); }));
  let event: ErrorEvent | undefined;
  for await (const ev of withTransportRetry(() => streamOf(wire), { label: wire, delay: async () => {} })) {
    if (ev.type === "error") event = ev as unknown as ErrorEvent;
  }
  return { event, calls: fetchCalls };
}

async function* streamOf(wire: Wire): AsyncIterable<{ type: string }> {
  yield* await OPEN[wire]();
}

describe("a provider's refused request", () => {
  it("has a wire listed for every provider", () => {
    expect(Object.keys(PROVIDER_WIRES).sort()).toEqual([...PROVIDER_IDS].sort());
    for (const wires of Object.values(PROVIDER_WIRES)) expect(wires.length).toBeGreaterThan(0);
  });

  it("is read by the shared reader in each wire's file", () => {
    for (const file of Object.values(WIRES)) {
      expect(existsSync(join(SRC, file)), file).toBe(true);
      expect(readFileSync(join(SRC, file), "utf8"), file).toContain("provider-error.js");
    }
  });

  describe.each(Object.keys(WIRES) as Wire[])("on %s", (wire) => {
    it("429 with Retry-After: 7 reaches the error event with its status and wait", async () => {
      const { event, calls } = await refusedBy(wire, 429, { "retry-after": "7" });
      expect(event).toMatchObject({ type: "error", statusCode: 429, retryAfterMs: 7000 });
      // classify() reads the status: a 429 is retried, up to the seam's 3 tries.
      expect(calls).toBe(3);
    });

    it(`${wire === "anthropic-http" ? 529 : 503} reaches the error event with its status`, async () => {
      const status = wire === "anthropic-http" ? 529 : 503;
      const { event, calls } = await refusedBy(wire, status, {});
      expect(event).toMatchObject({ type: "error", statusCode: status });
      expect(event?.retryAfterMs).toBeUndefined();
      expect(calls).toBe(3);
    });
  });

  it("carries the provider's own error code where its body has one", async () => {
    const expected: Record<Wire, string | undefined> = {
      "anthropic-http": "rate_limit_error",
      codex: "usage_limit_reached",
      "openai-http": "rate_limit_exceeded",
      "ollama-native": undefined,
      "gemini-native": "RESOURCE_EXHAUSTED",
    };
    for (const wire of Object.keys(WIRES) as Wire[]) {
      const { event } = await refusedBy(wire, 429, { "retry-after": "7" });
      expect(event?.providerCode, wire).toBe(expected[wire]);
    }
  });

  it("on Gemini, takes the wait from the body's RetryInfo when no header gives one", async () => {
    const { withTransportRetry } = await import("../canonical-loop/adapters/transport-retry.js");
    const body = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7s" }] } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 429 })));
    let event: ErrorEvent | undefined;
    for await (const ev of withTransportRetry(() => streamOf("gemini-native"), { label: "gemini", delay: async () => {} })) {
      if (ev.type === "error") event = ev as unknown as ErrorEvent;
    }
    expect(event).toMatchObject({ statusCode: 429, retryAfterMs: 7000, providerCode: "RESOURCE_EXHAUSTED" });
  });

  it("on Codex, takes the wait from a usage_limit_reached body's resets_in_seconds", async () => {
    const { withTransportRetry } = await import("../canonical-loop/adapters/transport-retry.js");
    const body = JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_in_seconds: 1800 } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 429, headers: { "content-type": "application/json" } })));
    let event: ErrorEvent | undefined;
    for await (const ev of withTransportRetry(() => streamOf("codex"), { label: "codex", delay: async () => {} })) {
      if (ev.type === "error") event = ev as unknown as ErrorEvent;
    }
    expect(event).toMatchObject({ statusCode: 429, retryAfterMs: 1_800_000, providerCode: "usage_limit_reached" });
  });
});

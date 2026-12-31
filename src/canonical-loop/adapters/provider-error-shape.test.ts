// Every provider's refused request reaches the canonical error event with what
// the reply said: its HTTP status, the wait it asked for, its error code.
//
// The retry seam (canonical-loop/adapters/transport-retry.ts) classifies an
// error by its status first and waits at least the provider's wait; both
// need every wire to put those on its error event, not only the
// one a bug showed up on (AGENTS.md: a model-path change lands for every
// provider). So every provider is listed here with the file that opens its
// HTTP request, a new provider fails until it has a row, and each wire is
// driven with a stubbed 429 (Retry-After: 7), a 503 / 529, and a connection
// refused on this machine and elsewhere.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import type { ProviderErrorFields } from "../../provider-error.js";
import type { Op } from "../../ops/types.js";
import type { AdapterReport, TurnInput } from "../adapter-contract.js";

// The adapters call the retry seam without a delay of their own; here it waits
// nothing, so a provider's 7 s is asked for and not slept through.
vi.mock("./transport-retry.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./transport-retry.js")>();
  return {
    ...real,
    withTransportRetry: <T extends { type: string }>(make: () => AsyncIterable<T>, opts: Parameters<typeof real.withTransportRetry>[1]) =>
      real.withTransportRetry(make, { ...opts, delay: async () => {} }),
  };
});

// Which of the two OpenAI-compatible wires serves a request; the masking rows
// pick it by hand, everything else gets the real answer.
vi.mock("./openai-compat/chat-transport.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./openai-compat/chat-transport.js")>();
  return { ...real, chatTransportFor: vi.fn(real.chatTransportFor) };
});

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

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
    const { defaultAnthropicTransport } = await import("./anthropic-transport.js");
    return defaultAnthropicTransport({ credential: "sk-ant-api03-test", source: "secrets-store" }).stream({ ...transportReq(), model: "claude-sonnet-4-6" });
  },
  codex: async () => {
    const { defaultCodexTransport } = await import("./codex-transport.js");
    return defaultCodexTransport({ credential: "test-token", source: "oauth" }).stream(transportReq());
  },
  "openai-http": async () => {
    const { OpenAIHttpAdapter } = await import("../../providers/adapters/openai-http.js");
    return new OpenAIHttpAdapter().stream(providerReq("https://api.example.test/v1"));
  },
  "ollama-native": async () => {
    const { OllamaNativeAdapter } = await import("../../providers/adapters/ollama-native.js");
    return new OllamaNativeAdapter().stream({ ...providerReq("http://127.0.0.1:11434/v1"), apiKey: "ollama" });
  },
  "gemini-native": async () => {
    const { defaultGeminiNativeTransport } = await import("./gemini-native-transport.js");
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
  const { withTransportRetry } = await import("./transport-retry.js");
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
      const { event, calls } = await refusedBy(wire, 429, { "retry-after": "7", "x-ratelimit-remaining-tokens": "0" });
      expect(event).toMatchObject({ type: "error", statusCode: 429, retryAfterMs: 7000 });
      // Which limit was hit rides the event too, for the recovery ladder's log.
      expect(event?.rateLimit).toBe("retry-after=7 remaining-tokens=0");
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

  // A local runtime that is not running is told apart from a provider that is
  // down, so the turn loop fails it fast instead of waiting it out
  // (turn-loop/provider-recovery-ladder.ts). fetch says it only in its cause.
  describe.each(Object.keys(WIRES) as Wire[])("on %s, a refused connection", (wire) => {
    const refusedAt = (address: string) =>
      failsWith(Object.assign(new Error(`connect ECONNREFUSED ${address}:11434`), { code: "ECONNREFUSED", address, port: 11434, syscall: "connect" }));
    async function failsWith(socket: Error): Promise<ErrorEvent | undefined> {
      const { withTransportRetry } = await import("./transport-retry.js");
      vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed", { cause: socket }); }));
      let event: ErrorEvent | undefined;
      for await (const ev of withTransportRetry(() => streamOf(wire), { label: wire, delay: async () => {} })) {
        if (ev.type === "error") event = ev as unknown as ErrorEvent;
      }
      return event;
    }

    it("at a loopback address reaches the error event as refusedOnLoopback", async () => {
      expect(await refusedAt("127.0.0.1")).toMatchObject({ type: "error", refusedOnLoopback: true });
    });

    it("at a remote address does not: it is unreachable", async () => {
      const event = await refusedAt("203.0.113.7");
      expect(event).toMatchObject({ type: "error", unreachable: true });
      expect(event?.refusedOnLoopback).toBeUndefined();
    });

    it("a name that does not resolve is unreachable too, and a connection that dropped is not", async () => {
      expect(await failsWith(Object.assign(new Error("getaddrinfo ENOTFOUND api.example.test"), { code: "ENOTFOUND", syscall: "getaddrinfo" }))).toMatchObject({ type: "error", unreachable: true });
      expect((await failsWith(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" })))?.unreachable).toBeUndefined();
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
    const { withTransportRetry } = await import("./transport-retry.js");
    const body = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7s" }] } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 429 })));
    let event: ErrorEvent | undefined;
    for await (const ev of withTransportRetry(() => streamOf("gemini-native"), { label: "gemini", delay: async () => {} })) {
      if (ev.type === "error") event = ev as unknown as ErrorEvent;
    }
    expect(event).toMatchObject({ statusCode: 429, retryAfterMs: 7000, providerCode: "RESOURCE_EXHAUSTED" });
  });

  it("on Codex, takes the wait from a usage_limit_reached body's resets_in_seconds", async () => {
    const { withTransportRetry } = await import("./transport-retry.js");
    const body = JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_in_seconds: 1800 } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 429, headers: { "content-type": "application/json" } })));
    let event: ErrorEvent | undefined;
    for await (const ev of withTransportRetry(() => streamOf("codex"), { label: "codex", delay: async () => {} })) {
      if (ev.type === "error") event = ev as unknown as ErrorEvent;
    }
    expect(event).toMatchObject({ statusCode: 429, retryAfterMs: 1_800_000, providerCode: "usage_limit_reached" });
  });
});

// Each adapter's loop over the retry seam: where a re-send's notice becomes a
// status report and a refusal's status and wait reach the turn loop. Every
// provider is listed with the call site that serves it, so a new provider
// fails until it has one.
type CallSite = "anthropic stream-consume" | "codex" | "gemini-native" | "openai-compat stream-once";
const CALL_SITE_FILES: Record<CallSite, string> = {
  "anthropic stream-consume": "canonical-loop/adapters/anthropic/stream-consume.ts",
  codex: "canonical-loop/adapters/codex.ts",
  "gemini-native": "canonical-loop/adapters/gemini-native.ts",
  "openai-compat stream-once": "canonical-loop/adapters/openai-compat/stream-once.ts",
};
const PROVIDER_CALL_SITES: Record<ProviderId, CallSite> = {
  codex: "codex",
  xai: "openai-compat stream-once",
  openai: "openai-compat stream-once",
  anthropic: "anthropic stream-consume",
  "anthropic-api": "anthropic stream-consume",
  local: "openai-compat stream-once",
  "ollama-cloud": "openai-compat stream-once",
  gemini: "gemini-native",
  custom: "openai-compat stream-once",
};

const turn: TurnInput = { opId: "op-notice", turnIdx: 0, messages: [{ messageId: "m0", role: "user", content: { text: "hi" } }], tools: [] };

/** A transport that refuses every request the same way. */
function refusing(fields: ProviderErrorFields) {
  return {
    async *stream() {
      yield { type: "error", code: `http_${fields.statusCode}`, message: "slow down", retryable: false, ...fields };
      yield { type: "done" };
    },
  };
}

/** The reports one call site makes for a provider that refuses every request. */
async function reportsOf(site: CallSite, status: number, retryAfterSeconds?: number): Promise<AdapterReport[]> {
  const reports: AdapterReport[] = [];
  const report = (r: AdapterReport) => { reports.push(r); };
  const fields: ProviderErrorFields = { statusCode: status, ...(retryAfterSeconds ? { retryAfterMs: retryAfterSeconds * 1000 } : {}) };
  const transport = refusing(fields) as never;
  if (site === "anthropic stream-consume") {
    const { AnthropicAdapter } = await import("./anthropic.js");
    await new AnthropicAdapter({ transport, model: "claude-sonnet-4-6" }).runTurn(turn, report);
  } else if (site === "codex") {
    const { CodexAdapter } = await import("./codex.js");
    await new CodexAdapter({ transport, model: "gpt-5.5" }).runTurn(turn, report);
  } else if (site === "gemini-native") {
    const { GeminiNativeAdapter } = await import("./gemini-native.js");
    await new GeminiNativeAdapter({ transport, model: "gemini-3.1-pro-preview", apiKey: "k" }).runTurn(turn, report);
  } else {
    const { streamOnce } = await import("./openai-compat/stream-once.js");
    const headers = { "content-type": "application/json", ...(retryAfterSeconds ? { "retry-after": String(retryAfterSeconds) } : {}) };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(BODY["openai-http"](status), { status, headers })));
    await streamOnce({ ...providerReq("https://api.example.test/v1"), signal: signal() }, report, { isAborted: () => false });
  }
  return reports;
}

describe("an adapter whose provider refuses before any answer", () => {
  it("has a call site listed for every provider, each forwarding the notice", () => {
    expect(Object.keys(PROVIDER_CALL_SITES).sort()).toEqual([...PROVIDER_IDS].sort());
    for (const file of Object.values(CALL_SITE_FILES)) {
      expect(readFileSync(join(SRC, file), "utf8"), file).toContain("forwardRetryNotice(ev, report)");
    }
  });

  describe.each(Object.keys(CALL_SITE_FILES) as CallSite[])("at %s", (site) => {
    it("reports a notice before each re-send, as status and never as content", async () => {
      const reports = await reportsOf(site, 503);
      expect(reports.filter((r) => r.kind === "retry_notice")).toEqual([
        { kind: "retry_notice", attempt: 2, of: 3, waitMs: expect.any(Number), reason: "overload" },
        { kind: "retry_notice", attempt: 3, of: 3, waitMs: expect.any(Number), reason: "overload" },
      ]);
      expect(reports.some((r) => r.kind === "stream_chunk" || r.kind === "reasoning_chunk")).toBe(false);
      expect(reports.find((r) => r.kind === "error")).toMatchObject({ kind: "error", statusCode: 503 });
    });

    it("waits the provider's Retry-After, and the error it reports in the end carries that wait", async () => {
      const reports = await reportsOf(site, 429, 7);
      const notices = reports.filter((r) => r.kind === "retry_notice");
      expect(notices).toHaveLength(2);
      for (const n of notices) expect(n).toMatchObject({ waitMs: 7_000, reason: "rateLimit" });
      expect(reports.find((r) => r.kind === "error")).toMatchObject({ kind: "error", statusCode: 429, retryAfterMs: 7_000 });
    });

    it("does not wait out a 90 s Retry-After inside the call: no notice, the wait on the error", async () => {
      const reports = await reportsOf(site, 429, 90);
      expect(reports.some((r) => r.kind === "retry_notice")).toBe(false);
      expect(reports.find((r) => r.kind === "error")).toMatchObject({ kind: "error", statusCode: 429, retryAfterMs: 90_000 });
    });
  });
});

/** The provider's adapter over the wire's real transport. */
async function runTurn(provider: ProviderId, wire: Wire, report: (r: AdapterReport) => void): Promise<void> {
  const site = PROVIDER_CALL_SITES[provider];
  if (site === "openai-compat stream-once") {
    const { streamOnce } = await import("./openai-compat/stream-once.js");
    const { chatTransportFor } = await import("./openai-compat/chat-transport.js");
    const { OllamaNativeAdapter } = await import("../../providers/adapters/ollama-native.js");
    const { OpenAIHttpAdapter } = await import("../../providers/adapters/openai-http.js");
    vi.mocked(chatTransportFor).mockResolvedValue(wire === "ollama-native" ? new OllamaNativeAdapter() : new OpenAIHttpAdapter());
    await streamOnce({ ...providerReq("https://api.example.test/v1"), signal: signal() }, report, { isAborted: () => false });
    return;
  }
  const transport = { stream: () => streamOf(wire) } as never;
  if (site === "anthropic stream-consume") {
    const { AnthropicAdapter } = await import("./anthropic.js");
    await new AnthropicAdapter({ transport, model: "claude-sonnet-4-6" }).runTurn(turn, report);
  } else if (site === "codex") {
    const { CodexAdapter } = await import("./codex.js");
    await new CodexAdapter({ transport, model: "gpt-5.5" }).runTurn(turn, report);
  } else {
    const { GeminiNativeAdapter } = await import("./gemini-native.js");
    await new GeminiNativeAdapter({ transport, model: "gemini-3.1-pro-preview", apiKey: "k" }).runTurn(turn, report);
  }
}

const rows = (Object.keys(PROVIDER_WIRES) as ProviderId[]).flatMap((p) => PROVIDER_WIRES[p].map((w) => [p, w] as const));

// The internet is down: no provider's client gets any reply, and each says so
// in its own shape. Every provider, over every wire it uses, ends in the
// ladder's wait for the connection (turn-loop/provider-recovery-ladder.ts), so
// a new one fails here until it does too.
describe("no reply at all, from every provider", () => {
  const nothing = { streamed: false, finalized: 0, toolCalls: 0, observedTools: 0 };
  const socket = (code: string, extra: object = {}) => Object.assign(new Error(`socket: ${code}`), { code, ...extra });

  /** Why the ladder parks a turn whose every request fails with `cause`. */
  async function waitFor(provider: ProviderId, wire: Wire, cause: Error): Promise<string | undefined> {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed", { cause }); }));
    const reports: AdapterReport[] = [];
    await runTurn(provider, wire, (r) => { reports.push(r); });
    const error = reports.find((r) => r.kind === "error");
    expect(error, `${provider} over ${wire}`).toBeDefined();
    const { recoverProviderOutage } = await import("../turn-loop/provider-recovery-ladder.js");
    const op = { id: `op-offline-${provider}`, lane: "interactive", canonical: { state: "running" }, contextPack: { routing: { preferredProvider: provider } } } as unknown as Op;
    return recoverProviderOutage(op, error, nothing)?.providerWait?.reason;
  }

  it("has every provider listed", () => {
    expect([...new Set(rows.map(([provider]) => provider))].sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it.each(rows)("%s over %s waits for the connection", async (provider, wire) => {
    const down: Record<string, Error> = {
      "the name did not resolve": socket("ENOTFOUND", { syscall: "getaddrinfo" }),
      "the resolver did not answer": socket("EAI_AGAIN", { syscall: "getaddrinfo" }),
      "no route": socket("ENETUNREACH", { syscall: "connect" }),
      "the connect went unanswered (undici)": socket("UND_ERR_CONNECT_TIMEOUT"),
      "every address went unanswered (Node)": Object.assign(new AggregateError([socket("ETIMEDOUT", { syscall: "connect" }), socket("ENETUNREACH", { syscall: "connect" })]), { code: "ETIMEDOUT" }),
    };
    for (const [what, cause] of Object.entries(down)) expect(await waitFor(provider, wire, cause), what).toBe("connection");
  });

  it.each(rows)("%s over %s keeps the outage schedule for what may be the provider's doing", async (provider, wire) => {
    const either: Record<string, Error> = {
      "a connection reset": socket("ECONNRESET", { syscall: "read" }),
      "a remote host that refused": socket("ECONNREFUSED", { syscall: "connect", address: "203.0.113.7" }),
    };
    for (const [what, cause] of Object.entries(either)) expect(await waitFor(provider, wire, cause), what).toBe("network");
  });
});

// A provider or proxy can quote the request it refused, credential included,
// and the text goes on to the op's record, the log and the user. The retry
// seam masks it for every provider, so what has to hold is that no adapter
// opens its transport any other way, and that each wire's own error comes out
// masked at the adapter's report.
describe("a credential in a provider's error text", () => {
  const RUN = "Zq8Rk2Wm5Tn9Xc4Vb7Lp";
  const SECRETS = [`sk-proj-${RUN}_${RUN}`, `sk-ant-api03-${RUN}`, "sk-Short1234", `xai-${RUN}${RUN}`, `AIza${RUN}abcdefghijklmno`, `eyJ${RUN}.eyJ${RUN}.${RUN}`, "Tok3nShort"];
  const quoted = `the task-runner key ${SECRETS.slice(0, -1).join(" and ")} with Authorization: Bearer Tok3nShort was refused`;

  async function errorsFrom(provider: ProviderId, wire: Wire, fetchImpl: () => Promise<Response>): Promise<string[]> {
    vi.stubGlobal("fetch", vi.fn(fetchImpl));
    const reports: AdapterReport[] = [];
    await runTurn(provider, wire, (r) => { reports.push(r); });
    return reports.flatMap((r) => (r.kind === "error" ? [r.message] : []));
  }

  function expectMasked(messages: string[]): void {
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      for (const secret of SECRETS) expect(message).not.toContain(secret);
      expect(message).toContain("the task-runner key");
      expect(message).toContain("[REDACTED]");
    }
  }

  it.each(rows)("from %s over %s is masked in a refusal's body", async (provider, wire) => {
    const body = wire === "ollama-native" ? { error: quoted } : { error: { message: quoted } };
    expectMasked(await errorsFrom(provider, wire, async () => new Response(JSON.stringify(body), { status: 400, headers: { "content-type": "application/json" } })));
  });

  it.each(rows)("from %s over %s is masked in the log of its retries", async (provider, wire) => {
    const lines: string[] = [];
    const heard = [vi.spyOn(console, "error"), vi.spyOn(console, "log")].map((s) => s.mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }));
    try {
      const body = wire === "ollama-native" ? { error: quoted } : { error: { message: quoted } };
      expectMasked(await errorsFrom(provider, wire, async () => new Response(JSON.stringify(body), { status: 503, headers: { "content-type": "application/json" } })));
    } finally {
      for (const spy of heard) spy.mockRestore();
    }
    const log = lines.join("\n");
    expect(log).toContain("the task-runner key");
    // The log cuts the text short, so half a key is a leak too.
    for (const secret of [RUN.slice(0, 8), ...SECRETS]) expect(log).not.toContain(secret);
  });

  it.each(rows)("from %s over %s takes nothing from the wait and the code beside it", async (provider, wire) => {
    const said = 'sent "api_key=ab@cdefgh12" here';
    const body = wire === "ollama-native" ? { error: said } : { error: { type: "rate_limit_exceeded", code: "rate_limit_exceeded", message: said, resets_in_seconds: 60, details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "60s" }] } };
    const headers: Record<string, string> = { "content-type": "application/json", ...(wire === "codex" || wire === "gemini-native" ? {} : { "retry-after": "60" }) };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 429, headers })));
    const reports: AdapterReport[] = [];
    await runTurn(provider, wire, (r) => { reports.push(r); });
    const error = reports.find((r) => r.kind === "error");
    expect(error).toMatchObject({ statusCode: 429, retryAfterMs: 60_000, ...(wire === "ollama-native" ? {} : { providerCode: "rate_limit_exceeded" }) });
    expect((error as { message: string }).message).not.toContain("cdefgh12");
  });

  it("is masked at every call site when the transport throws", async () => {
    const { withTransportRetry } = await import("./transport-retry.js");
    const thrown = async function* (): AsyncIterable<{ type: string }> { throw Object.assign(new Error(quoted), { status: 400 }); };
    let message = "";
    try { for await (const _ of withTransportRetry(thrown, { label: "any" })) { /* nothing arrives */ } } catch (e) { message = (e as Error).message; }
    expectMasked([message]);
  });

  it("has no way round the seam: every adapter opens its transport through it, and no transport keeps a list", () => {
    const adapters = join(SRC, "canonical-loop", "adapters");
    const files = readdirSync(adapters, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    for (const file of files) {
      const source = readFileSync(join(adapters, file), "utf8");
      const opens = source.match(/\btransport\.stream\(/g)?.length ?? 0;
      const seams = source.match(/withTransportRetry\(\s*\(\) => transport\.stream\(/g)?.length ?? 0;
      expect(seams, file).toBe(opens);
      expect(source, file).not.toMatch(/REDACTED/);
    }
    for (const file of Object.values(CALL_SITE_FILES)) expect(readFileSync(join(SRC, file), "utf8"), file).toMatch(/withTransportRetry\(\s*\(\) => transport\.stream\(/);
  });
});

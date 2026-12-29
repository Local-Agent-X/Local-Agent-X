/**
 * Cross-seam invariant: once context-sizing.ts has applied a size to the chat
 * model, NOTHING that talks to that model asks for another one. Ollama reloads
 * a runner whenever a request's num_ctx differs from the loaded one
 * (server/sched.go needsReload, ollama@16b4376a lines 1390-1438; a request
 * with no num_ctx is compared at the runtime default), so one stray size is a
 * 5-15 s reload of a 17 GB model, and another when chat asks for its size back.
 *
 * Covered paths: the chat request itself (native transport), the chat
 * residency hold, voice-ws's warm (config.ollamaUrl spelling, no size), a
 * background dispatch (llm-dispatch/ollama.ts), the classifier cold-skip warm
 * (classify-with-llm-dispatch.ts) and the /v1 tool-capability probe (which
 * cannot carry a size, so must not fire).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A cold unsized warm decides through the default deps, whose GPU reader
// runs nvidia-smi; pin the card so the decision is the same on a CI runner.
vi.mock("./gpu-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gpu-memory.js")>()),
  machineGpuMemory: async () => ({ name: "NVIDIA GeForce RTX 5090", totalBytes: 32_607 * 1024 * 1024, source: "measured" }),
  // What the card holds as the model loads: no other program, unless a test says so.
  readGpuUsedBytes: async () => card.used,
  readOllamaVramBytes: async () => card.ollama,
}));
const card = vi.hoisted(() => ({ used: 1e9, ollama: 0 }));

// Every URL in this file is a stub target; the global fetch below answers all
// of them, so nothing leaves the process. "localhost" is how config.ollamaUrl
// spells what discovery calls 127.0.0.1.
vi.hoisted(() => { process.env.LAX_OLLAMA_URL = "http://localhost:11499"; });

const { ensureContextDecision, _resetContextSizingForTests, appliedContext, sizingKey } = await import("./context-sizing.js");
const { _resetTenantChecksForTests } = await import("./context-sizing-tenants.js");
const { ContextSizingStore } = await import("./context-sizing-store.js");
const { fakeFetchJson, referenceRuntime } = await import("./context-sizing.test-helper.js");
const { holdChatModelResidency, releaseChatModelResidency, warmModel, dispatchNumCtx, _resetResidencyCache } = await import("./residency.js");
const { callOllama } = await import("../llm-dispatch/ollama.js");
const { resolveProviderCall } = await import("../classifiers/classify-with-llm-dispatch.js");
const { maybeVerifyToolSupport } = await import("../providers/tool-capability-probe.js");
const { OllamaNativeAdapter } = await import("../providers/adapters/ollama-native.js");

const ROOT = "http://127.0.0.1:11499";
const MODEL = "qwen3.6:27b";
let dir: string;
let applied: number;
const sizes: Array<{ path: string; numCtx: number | undefined }> = [];
const v1Calls: string[] = [];

function ndjsonDone(): Response {
  return new Response(`${JSON.stringify({ message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop", eval_count: 1 })}\n`);
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-invariant-"));
  process.env.LAX_DATA_DIR = dir;
  _resetContextSizingForTests();
  // The sizing probes an unsized warm fires before it warms; answered with the
  // reference runtime so a cold warm can decide like the chat preflight does.
  const probes = fakeFetchJson(referenceRuntime());
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/api/ps") return new Response(JSON.stringify({ models: [] })); // cold: nothing loaded
    if (path === "/api/version" || path === "/api/tags" || path === "/api/show") {
      return new Response(JSON.stringify(await probes(url, init)));
    }
    if (path.endsWith("/chat/completions")) { v1Calls.push(url); return new Response("{}"); }
    const body = JSON.parse(String(init?.body ?? "{}")) as { options?: { num_ctx?: number } };
    sizes.push({ path, numCtx: body.options?.num_ctx });
    return path === "/api/chat" ? ndjsonDone() : new Response(JSON.stringify({ response: "{}" }));
  }));
  await ensureContextDecision(ROOT, MODEL);
  applied = appliedContext(ROOT, MODEL)!;
});

afterAll(() => {
  releaseChatModelResidency();
  vi.unstubAllGlobals();
  delete process.env.LAX_DATA_DIR;
  delete process.env.LAX_OLLAMA_URL;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  sizes.length = 0;
  v1Calls.length = 0;
  _resetResidencyCache();
});

describe("every path to the sized chat model asks for its applied size", () => {
  it("the sizing applied a real size to begin with", () => {
    expect(applied).toBe(180_224); // 27B on the 32 GB card, no background models to leave room for
  });

  it("the chat request (native /api/chat)", async () => {
    for await (const _ of new OllamaNativeAdapter().stream({
      apiKey: "ollama", model: MODEL, baseURL: `${ROOT}/v1`, systemPrompt: "s", messages: [{ role: "user", content: "hi" }], tools: [],
    })) { /* drain */ }
    expect(sizes).toEqual([{ path: "/api/chat", numCtx: applied }]);
  });

  it("the chat residency hold", async () => {
    holdChatModelResidency(ROOT, MODEL);
    await expect.poll(() => sizes.length).toBe(1);
    expect(sizes).toEqual([{ path: "/api/generate", numCtx: applied }]);
  });

  it("voice-ws's unsized warm, through config.ollamaUrl's spelling of the endpoint", async () => {
    warmModel("http://localhost:11499", MODEL);
    await expect.poll(() => sizes.length).toBe(1);
    expect(sizes[0].numCtx).toBe(applied);
  });

  it("a background dispatch to the chat model while it is not loaded", async () => {
    expect(await dispatchNumCtx(ROOT, MODEL, 17e9)).toBe(applied);
    await callOllama("classify this", MODEL, 0, 64, 5_000);
    expect(sizes).toEqual([{ path: "/api/generate", numCtx: applied }]);
  });

  it("the classifier's cold-skip warm", async () => {
    const result = await resolveProviderCall({
      provider: "local", apiKey: "", model: MODEL, systemPrompt: "s", userPrompt: "u", role: "routing",
      maxChars: 100, maxTokens: 32, timeoutMs: 3_000, defaultTimeoutMs: 3_000,
      linkedSignal: new AbortController().signal, certifiedLocalTarget: undefined,
      logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } as never,
    });
    expect(result.kind).toBe("skip");
    await expect.poll(() => sizes.length).toBe(1);
    expect(sizes[0]).toEqual({ path: "/api/generate", numCtx: applied });
  });

  it("the /v1 tool probe, which cannot carry a size, does not fire", async () => {
    await maybeVerifyToolSupport(`${ROOT}/v1`, MODEL, "ollama");
    expect(v1Calls).toEqual([]);
  });

  it("an unsized model is left alone by every path (no size invented)", async () => {
    warmModel(ROOT, "unsized:7b");
    await expect.poll(() => sizes.length).toBe(1);
    expect(sizes[0].numCtx).toBeUndefined();
  });

  // A classifier warm fired six seconds before the chat preflight decided the
  // size, loaded the 27B at the runtime default, and chat reloaded it (live,
  // 2026-09-28). A warm with no size on record now decides before it fires.
  it("a cold unsized warm for a model with no decision decides first, then warms at that size", async () => {
    expect(appliedContext(ROOT, "qwen3:8b")).toBeUndefined();
    warmModel(ROOT, "qwen3:8b");
    await expect.poll(() => sizes.length).toBe(1);
    expect(sizes[0]).toEqual({ path: "/api/generate", numCtx: 40_960 });
    expect(appliedContext(ROOT, "qwen3:8b")).toBe(40_960);
  });

  // The first message after a restart loaded the model three times: at a size
  // decided for an older Ollama, at the new one, and at one fitted around the
  // other programs (live, 2026-12-28).
  it("every load after a restart asks for the one settled size, not the one on file", async () => {
    const store = new ContextSizingStore(join(dir, "local-context-sizing.json"));
    const onFile = store.read(sizingKey(ROOT, MODEL))!;
    store.write({ ...onFile, fingerprint: "an older runtime", numCtx: 172_032 });
    _resetContextSizingForTests();
    _resetTenantChecksForTests();
    releaseChatModelResidency();
    card.used = 9e9; // a voice engine beside it
    try {
      expect(appliedContext(ROOT, MODEL)).toBe(172_032);
      const [background] = await Promise.all([dispatchNumCtx(ROOT, MODEL, 17e9), warmModel(ROOT, MODEL)]);
      holdChatModelResidency(ROOT, MODEL);
      await expect.poll(() => sizes.length).toBe(2);
      const settled = appliedContext(ROOT, MODEL)!;
      expect(settled).toBeLessThan(applied);
      expect([background, ...sizes.map((s) => s.numCtx)]).toEqual([settled, settled, settled]);
    } finally {
      card.used = 1e9;
      _resetContextSizingForTests();
      _resetTenantChecksForTests();
    }
  });
});

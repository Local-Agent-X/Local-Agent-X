/**
 * A local model nobody has profiled is set up from what its runtime says. The
 * /api/show shapes are Ollama 0.40.26's, read live 2026-12-31.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveOutputReserve } from "../context-manager/output-reserve.js";
import { OUTPUT_RESERVE_TOKENS } from "../context-manager/request-fit.js";
import { classifyModel } from "../model-tiers.js";
import { DEFAULT_TEMPERATURE } from "../default-temperature.js";
import { buildOllamaChatBody } from "../providers/adapters/ollama-native-request.js";
import type { ProviderRequest } from "../providers/adapter/types.js";
import { createOpenAICompatAdapter } from "../canonical-loop/adapters/openai-compat.js";
import { noteRuntimeDeclarations, parseSampling } from "./runtime-declared.js";
import type { LocalModel, LocalRuntimeInfo } from "./types.js";

const { found, sent } = vi.hoisted(() => ({ found: { model: null as unknown }, sent: [] as unknown[] }));
vi.mock("./cache.js", async (real) => ({ ...(await real<typeof import("./cache.js")>()), getLocalModel: () => found.model }));
vi.mock("./index.js", async (real) => ({ ...(await real<typeof import("./index.js")>()), getRuntimeForModel: () => found.model }));
vi.mock("../canonical-loop/adapters/openai-compat/stream-once.js", async (real) => ({
  ...(await real<typeof import("../canonical-loop/adapters/openai-compat/stream-once.js")>()),
  streamOnce: async (req: unknown) => { sent.push(req); throw new Error("sent"); },
}));

const MODELFILE = "temperature                    1\ntop_k                          20\ntop_p                          0.95\nmin_p                          0\npresence_penalty               0\nrepeat_penalty                 1";
const GGUF = { "general.sampling.temp": 1, "general.sampling.top_k": 64, "general.sampling.top_p": 0.95 };
const model = (over: Partial<LocalModel>): LocalModel => ({ id: "new-model:latest", contextWindow: 65_536, tools: true, ...over });
const serve = (m: LocalModel) => { found.model = m; noteRuntimeDeclarations([{ models: [m] } as unknown as LocalRuntimeInfo]); };

afterEach(() => { found.model = null; sent.length = 0; noteRuntimeDeclarations(null); });

describe("parseSampling", () => {
  it("reads the Modelfile's values", () => {
    expect(parseSampling(MODELFILE, {})).toEqual({ temperature: 1, topK: 20, topP: 0.95, minP: 0, presencePenalty: 0, repeatPenalty: 1 });
  });
  it("reads the model file's own for one pulled without a Modelfile, and the Modelfile wins", () => {
    expect(parseSampling("", GGUF)).toEqual({ temperature: 1, topK: 64, topP: 0.95 });
    expect(parseSampling("temperature 0.3", GGUF)).toEqual({ temperature: 0.3, topK: 64, topP: 0.95 });
  });
  it("states nothing the runtime did not", () => {
    expect(parseSampling('stop "<|im_end|>"', { "general.architecture": "llama" })).toEqual({});
    expect(parseSampling(undefined, undefined)).toEqual({});
  });
});

describe("an unprofiled local model's sampling on the wire", () => {
  const request = async (id: string, temperature?: number): Promise<ProviderRequest> => {
    const adapter = createOpenAICompatAdapter({ model: id, baseURL: "http://127.0.0.1:11434/v1", apiKey: "k", temperature });
    return (adapter as unknown as { turnRequest(i: unknown, e: undefined): ProviderRequest })
      .turnRequest({ opId: "o", turnIdx: 1, messages: [], tools: [] }, undefined);
  };
  const options = (req: ProviderRequest) => buildOllamaChatBody(req, { useTools: false, extraBody: {}, think: undefined, numPredict: undefined, includeFormat: false, keepAlive: "1m" }).options;

  it("is its author's, not the app's default", async () => {
    serve(model({ sampling: parseSampling("", GGUF) }));
    expect(options(await request("new-model:latest", DEFAULT_TEMPERATURE))).toEqual({ temperature: 1, top_k: 64, top_p: 0.95 });
  });
  it("is left to the runtime when nobody states one", async () => {
    serve(model({}));
    expect(options(await request("new-model:latest", DEFAULT_TEMPERATURE))).toEqual({});
  });
  it("keeps a temperature the owner or a job chose", async () => {
    serve(model({ sampling: { temperature: 1, topK: 20 } }));
    expect(options(await request("new-model:latest", 0.3))).toEqual({ temperature: 0.3, top_k: 20 });
  });
  it("a profile still outranks the runtime, and a model no runtime serves keeps the default", async () => {
    serve(model({ id: "qwen3.6:27b", sampling: { temperature: 1 } }));
    expect((await request("qwen3.6:27b", DEFAULT_TEMPERATURE)).temperature).toBe(0.6);
    found.model = null;
    expect((await request("grok-4.7")).temperature).toBe(DEFAULT_TEMPERATURE);
  });
});

describe("what an unprofiled local model can do", () => {
  const HF = "hf.co/someone/Llama-3.2-3B-GGUF:Q4_K_M";
  it("a small one is small whatever its name says", () => {
    expect(classifyModel(HF)).toBe("medium");
    serve(model({ id: HF, parameterCount: 3_212_749_888 }));
    expect(classifyModel(HF)).toBe("weak");
    serve(model({ id: HF, parameterCount: 27_854_794_240 }));
    expect(classifyModel(HF)).toBe("medium");
  });
  it("one that thinks keeps room in its window for the thinking", () => {
    serve(model({ thinking: { values: ["low", "high"], default: "high" } }));
    expect(resolveOutputReserve("new-model:latest", 65_536)).toBe(4_096);
    serve(model({ thinking: { values: [false, "off"], default: false } }));
    expect(resolveOutputReserve("new-model:latest", 65_536)).toBe(OUTPUT_RESERVE_TOKENS);
  });
});

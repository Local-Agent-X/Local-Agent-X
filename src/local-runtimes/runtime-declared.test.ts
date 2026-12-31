/**
 * A local model nobody has profiled is set up from what its runtime says. The
 * /api/show shapes are Ollama 0.40.26's, read live 2026-12-31.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveOutputReserve } from "../context-manager/output-reserve.js";
import { OUTPUT_RESERVE_TOKENS } from "../context-manager/request-fit.js";
import { classifyModel } from "../model-tiers.js";
import { noteRuntimeDeclarations, parseSampling } from "./runtime-declared.js";
import type { LocalModel, LocalRuntimeInfo } from "./types.js";

const { found } = vi.hoisted(() => ({ found: { model: null as unknown } }));
vi.mock("./cache.js", async (real) => ({ ...(await real<typeof import("./cache.js")>()), getLocalModel: () => found.model }));
vi.mock("./index.js", async (real) => ({ ...(await real<typeof import("./index.js")>()), getRuntimeForModel: () => found.model }));

const MODELFILE = "temperature                    1\ntop_k                          20\ntop_p                          0.95\nmin_p                          0\npresence_penalty               0\nrepeat_penalty                 1";
const GGUF = { "general.sampling.temp": 1, "general.sampling.top_k": 64, "general.sampling.top_p": 0.95 };
const model = (over: Partial<LocalModel>): LocalModel => ({ id: "new-model:latest", contextWindow: 65_536, tools: true, ...over });
const serve = (m: LocalModel) => { found.model = m; noteRuntimeDeclarations([{ models: [m] } as unknown as LocalRuntimeInfo]); };

afterEach(() => { found.model = null; noteRuntimeDeclarations(null); });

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

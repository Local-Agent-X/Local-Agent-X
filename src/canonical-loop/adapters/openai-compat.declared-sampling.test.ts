/**
 * What a local model nobody has profiled is sent for sampling: the values its
 * runtime declares (local-runtimes/runtime-declared.ts), as they leave the adapter.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TEMPERATURE } from "../../default-temperature.js";
import { noteRuntimeDeclarations, parseSampling } from "../../local-runtimes/runtime-declared.js";
import type { LocalModel, LocalRuntimeInfo } from "../../local-runtimes/types.js";
import type { ProviderRequest } from "../../providers/adapter/types.js";
import { buildOllamaChatBody } from "../../providers/adapters/ollama-native-request.js";
import { createOpenAICompatAdapter } from "./openai-compat.js";

const { found } = vi.hoisted(() => ({ found: { model: null as unknown } }));
vi.mock("../../local-runtimes/cache.js", async (real) => ({ ...(await real<typeof import("../../local-runtimes/cache.js")>()), getLocalModel: () => found.model }));
vi.mock("../../local-runtimes/index.js", async (real) => ({ ...(await real<typeof import("../../local-runtimes/index.js")>()), getRuntimeForModel: () => found.model }));

const GGUF = { "general.sampling.temp": 1, "general.sampling.top_k": 64, "general.sampling.top_p": 0.95 };
const model = (over: Partial<LocalModel>): LocalModel => ({ id: "new-model:latest", contextWindow: 65_536, tools: true, ...over });
const serve = (m: LocalModel) => { found.model = m; noteRuntimeDeclarations([{ models: [m] } as unknown as LocalRuntimeInfo]); };

afterEach(() => { found.model = null; noteRuntimeDeclarations(null); });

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

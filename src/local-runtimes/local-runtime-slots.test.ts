// How many calls each local runtime serves at once, read where it says.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _resetRuntimeSlotsForTests, llamaCppSlots, lmStudioLoaded, lmStudioParallel, ollamaParallelFromEnv, runtimeProduct, runtimeSlots, SLOT_COUNT_SOURCE, type RuntimeProduct,
} from "./local-runtime-slots.js";
import type { LocalRuntimeInfo } from "./types.js";

const rt = (kind: LocalRuntimeInfo["kind"], label: string): LocalRuntimeInfo => ({
  kind, id: `${label}@127.0.0.1`, label, endpoint: { baseUrl: "http://127.0.0.1:1234", origin: "auto" },
  chatBaseUrl: "http://127.0.0.1:1234/v1", models: [], refreshedAt: 0,
});

afterEach(() => { _resetRuntimeSlotsForTests(); vi.unstubAllGlobals(); });

describe("every local runtime has a decided source for its slot count", () => {
  // A product added to RuntimeProduct without a row here fails to compile;
  // this pins what each row says, so a change is a decision.
  const DECIDED: Record<RuntimeProduct, RegExp> = {
    "Ollama": /OLLAMA_NUM_PARALLEL/,
    "LM Studio": /config\.parallel/,
    "llama.cpp": /total_slots/,
    "vLLM": /not reported: 1/,
    "other": /not reported: 1/,
  };
  it.each(Object.keys(DECIDED) as RuntimeProduct[])("%s", (product) => {
    expect(SLOT_COUNT_SOURCE[product]).toMatch(DECIDED[product]);
  });

  it("each runtime is told apart by its kind and the product its probe named", () => {
    expect(runtimeProduct(rt("ollama", "Ollama"))).toBe("Ollama");
    expect(runtimeProduct(rt("openai-compat", "LM Studio"))).toBe("LM Studio");
    expect(runtimeProduct(rt("openai-compat", "llama.cpp"))).toBe("llama.cpp");
    expect(runtimeProduct(rt("openai-compat", "vLLM"))).toBe("vLLM");
    expect(runtimeProduct(rt("openai-compat", "LocalAI"))).toBe("other");
  });
});

describe("reading the count", () => {
  it("Ollama: OLLAMA_NUM_PARALLEL when set, else its default of one", () => {
    expect(ollamaParallelFromEnv({})).toBe(1);
    expect(ollamaParallelFromEnv({ OLLAMA_NUM_PARALLEL: "2" })).toBe(2);
    expect(ollamaParallelFromEnv({ OLLAMA_NUM_PARALLEL: "0" })).toBe(1);
    expect(ollamaParallelFromEnv({ OLLAMA_NUM_PARALLEL: "lots" })).toBe(1);
  });

  it("LM Studio: the loaded instance's parallel predictions; a model not loaded says nothing", () => {
    const body = { models: [{ key: "gemma-4-e4b", loaded_instances: [{ id: "gemma-4-e4b", config: { context_length: 8192, parallel: 4 } }] }, { key: "idle", loaded_instances: [] }] };
    expect(lmStudioParallel(body, "gemma-4-e4b")).toBe(4);
    expect(lmStudioParallel(body, "idle")).toBeNull();
    expect(lmStudioParallel({}, "gemma-4-e4b")).toBeNull();
  });

  it("LM Studio says whether a model is loaded; a model it does not list says nothing", () => {
    const body = { models: [{ key: "a", loaded_instances: [{ id: "a" }] }, { key: "b", loaded_instances: [] }] };
    expect(lmStudioLoaded(body, "a")).toBe(true);
    expect(lmStudioLoaded(body, "b")).toBe(false);
    expect(lmStudioLoaded(body, "c")).toBeNull();
    expect(lmStudioLoaded({ data: [] }, "a")).toBeNull();
  });

  it("llama.cpp: /props total_slots", () => {
    expect(llamaCppSlots({ total_slots: 2 })).toBe(2);
    expect(llamaCppSlots({})).toBeNull();
  });

  it("a runtime that cannot be read counts as one, and a read is reused for a minute", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ models: [{ key: "m", loaded_instances: [{ config: { parallel: 4 } }] }] })));
    vi.stubGlobal("fetch", fetchMock);
    let now = 0;
    expect(await runtimeSlots(rt("openai-compat", "LM Studio"), "m", () => now)).toBe(4);
    now = 30_000;
    expect(await runtimeSlots(rt("openai-compat", "LM Studio"), "m", () => now)).toBe(4);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));
    now = 120_000;
    expect(await runtimeSlots(rt("openai-compat", "LM Studio"), "m", () => now)).toBe(1);
    expect(await runtimeSlots(rt("openai-compat", "vLLM"), "m")).toBe(1);
  });
});

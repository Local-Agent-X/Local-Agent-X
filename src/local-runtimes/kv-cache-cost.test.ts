import { describe, expect, it } from "vitest";
import { MUSE_GLIMMER_30B_INFO, QWEN36_27B_INFO, QWEN3_8B_INFO, QWEN4_35B_A3B_INFO } from "./context-sizing.test-helper.js";
import { kvCacheCost } from "./kv-cache-cost.js";

const MIB = 1024 ** 2;

/** A uniform model of `arch`: 24 layers, 4 KV heads of 128 + 128, so 2,048
 *  bytes a layer a token at f16 and 49,152 with every layer in full. */
const uniform = (arch: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  "general.architecture": arch, [`${arch}.block_count`]: 24, [`${arch}.attention.head_count`]: 16,
  [`${arch}.attention.head_count_kv`]: 4, [`${arch}.attention.key_length`]: 128, [`${arch}.attention.value_length`]: 128,
  ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`${arch}.${k}`, v])),
});
const LAYER = 2_048;
const FULL = { bytesPerToken: 24 * LAYER, fixedBytes: 0 };

describe("kvCacheCost: what Ollama 0.40.26 allocated for the same file (its server.log, 2026-12)", () => {
  it("muse-glimmer-1.5:30b: 416 MiB for 32,768 cells and 117 MiB for its sliding layers", () => {
    const cost = kvCacheCost(MUSE_GLIMMER_30B_INFO)!;
    expect(cost.bytesPerToken * 32_768).toBe(416 * MIB);
    expect(cost.bytesPerToken * 163_840).toBe(2_080 * MIB);
    expect(cost.fixedBytes).toBe(117 * MIB);
  });

  it("qwen4:35b-a3b: KV and index keys of the 10 attention layers and the draft layer, 6,820 MiB for 253,952 cells", () => {
    const cost = kvCacheCost(QWEN4_35B_A3B_INFO)!;
    expect(cost).toEqual({ bytesPerToken: 28_160, fixedBytes: 0 });
    expect(cost.bytesPerToken * 253_952).toBe((4_960 + 1_240 + 496 + 124) * MIB);
  });
});

describe("kvCacheCost: layers that attend in full", () => {
  it("sums a hybrid model's per-layer KV heads: 16 of 64 qwen35 layers attend", () => {
    // 16 layers x 4 heads x (256 + 256) x 2 bytes. Measured slope 63.6-67.6 KB/token.
    expect(kvCacheCost(QWEN36_27B_INFO)).toEqual({ bytesPerToken: 65_536, fixedBytes: 0 });
  });

  it("uses block_count x head_count_kv for a uniform model", () => {
    // 36 x 8 x (128 + 128) x 2 = 147,456 (runtime-facts.md: ~144 KB/token).
    expect(kvCacheCost(QWEN3_8B_INFO)).toEqual({ bytesPerToken: 147_456, fixedBytes: 0 });
  });

  it("scales with the KV cache type", () => {
    expect(kvCacheCost(QWEN3_8B_INFO, "q8_0")!.bytesPerToken).toBe(Math.round(36 * 8 * 256 * (34 / 32)));
    expect(kvCacheCost(QWEN3_8B_INFO, "q4_0")!.bytesPerToken).toBe(Math.round(36 * 8 * 256 * (18 / 32)));
    expect(kvCacheCost(MUSE_GLIMMER_30B_INFO, "q8_0")!.fixedBytes).toBe(117 * MIB * (17 / 32));
  });

  it("derives head_dim from embedding / head_count when key_length is absent (Ollama's own estimate)", () => {
    const info = { ...QWEN3_8B_INFO };
    delete info["qwen3.attention.key_length"];
    expect(kvCacheCost(info)!.bytesPerToken).toBe(36 * 8 * (128 + 128) * 2);
  });

  it("honours full_attention_interval on a scalar-headed hybrid that does not list its recurrent layers", () => {
    const info = {
      "general.architecture": "qwen3next", "qwen3next.block_count": 48, "qwen3next.attention.head_count": 16,
      "qwen3next.attention.head_count_kv": 2, "qwen3next.attention.key_length": 256, "qwen3next.full_attention_interval": 4,
    };
    expect(kvCacheCost(info)!.bytesPerToken).toBe(12 * 2 * 512 * 2);
  });

  it("is null when model_info cannot say", () => {
    expect(kvCacheCost({})).toBeNull();
    expect(kvCacheCost({ "general.architecture": "x", "x.block_count": 10 })).toBeNull();
  });
});

describe("kvCacheCost: sliding-window layers hold their window, not num_ctx", () => {
  // One layer in `period` attends in full, per src/models/<arch>.cpp in llama.cpp.
  it.each([
    ["gemma3", 6], ["gemma3n", 5], ["gpt-oss", 2], ["cohere2", 4], ["olmo2", 4], ["exaone4", 4], ["plamo3", 8], ["muse-glimmer", 4],
    // The first of each group attends in full here, the last above.
    ["smallthinker", 4], ["cohere2moe", 4], ["laguna", 4],
  ])("%s: one layer in %i attends in full, from the engine's own layout", (arch, period) => {
    const full = Math.floor(24 / period);
    expect(kvCacheCost(uniform(arch, { "attention.sliding_window": 1_024 }))).toEqual({
      bytesPerToken: full * LAYER, fixedBytes: (24 - full) * LAYER * (1_024 + 1_024),
    });
  });

  it("a pattern in the file wins over the engine's layout, as a list or as a period", () => {
    const list = Array.from({ length: 24 }, (_, i) => i !== 0);
    expect(kvCacheCost(uniform("gemma3", { "attention.sliding_window": 1_024, "attention.sliding_window_pattern": list }))!.bytesPerToken).toBe(LAYER);
    expect(kvCacheCost(uniform("gemma3", { "attention.sliding_window": 1_024, "attention.sliding_window_pattern": 12 }))!.bytesPerToken).toBe(2 * LAYER);
  });

  it("an architecture newer than this file is read from the pattern it lists", () => {
    const list = Array.from({ length: 24 }, (_, i) => i % 3 !== 2);
    expect(kvCacheCost(uniform("brand-new", { "attention.sliding_window": 512, "attention.sliding_window_pattern": list }))).toEqual({
      bytesPerToken: 8 * LAYER, fixedBytes: 16 * LAYER * (512 + 1_024),
    });
  });

  it("uses the engine's window when the file names none (gemma2), and none when the file says 0 (llama4)", () => {
    expect(kvCacheCost(uniform("gemma2"))).toEqual({ bytesPerToken: 12 * LAYER, fixedBytes: 12 * LAYER * (4_096 + 1_024) });
    expect(kvCacheCost(uniform("llama4", { "attention.sliding_window": 0 }))).toEqual(FULL);
  });

  it("costs in full what it cannot settle: phi3's window is ignored by the engine, an unknown one has no layout", () => {
    expect(kvCacheCost(uniform("phi3", { "attention.sliding_window": 2_047 }))).toEqual(FULL);
    expect(kvCacheCost(uniform("brand-new", { "attention.sliding_window": 4_096 }))).toEqual(FULL);
    expect(kvCacheCost(uniform("brand-new", { "attention.sliding_window": 4_096, "attention.sliding_window_pattern": [true, true] }))).toEqual(FULL);
    expect(kvCacheCost(uniform("gemma3"))).toEqual(FULL);
  });

  it("gemma4: sliding layers have their own head size, and the shared layers keep no cache", () => {
    const list = Array.from({ length: 24 }, (_, i) => i % 6 !== 5);
    const cost = kvCacheCost(uniform("gemma4", {
      "attention.sliding_window": 512, "attention.sliding_window_pattern": list, "attention.shared_kv_layers": 12,
      "attention.key_length_swa": 64, "attention.value_length_swa": 64,
    }));
    expect(cost).toEqual({ bytesPerToken: 2 * LAYER, fixedBytes: 10 * (LAYER / 2) * (512 + 1_024) });
  });
});

describe("kvCacheCost: sparse attention keeps index keys", () => {
  it("costs the most any engine cache keeps for an architecture it has not measured", () => {
    const cost = kvCacheCost(uniform("deepseek32", { "attention.indexer.key_length": 128 }))!;
    expect(cost.bytesPerToken).toBe(24 * (LAYER + 3 * 128 * 2));
  });
});

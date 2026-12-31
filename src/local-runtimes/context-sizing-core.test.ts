import { describe, expect, it } from "vitest";
import {
  CONTEXT_FLOOR,
  chooseContext,
  declaredContextLength,
  findPsRow,
  estimateResidentBytes,
  nativeContextLength,
  parsePsRows,
  spillBytes,
  steppedDownContext,
} from "./context-sizing-core.js";

import {
  EMBEDDER_VRAM, MUSE_GLIMMER_30B_INFO, QWEN36_27B_INFO, QWEN3_8B_INFO, QWEN4_35B_A3B_INFO, RTX_5090, WEIGHTS_27B, WEIGHTS_8B, WEIGHTS_MUSE_30B,
} from "./context-sizing.test-helper.js";
import { kvCacheCost } from "./kv-cache-cost.js";

describe("declaredContextLength", () => {
  it("reads num_ctx from /api/show's parameters text, and only that", () => {
    const params = "presence_penalty               0\ntop_p                          0.95\nnum_ctx                        172032";
    expect(declaredContextLength(params)).toBe(172_032);
    expect(declaredContextLength("num_predict 4096\ntop_k 20")).toBeNull();
    expect(declaredContextLength(undefined)).toBeNull();
  });
});

describe("nativeContextLength", () => {
  it("reads the native window from <arch>.context_length, ignoring the vision tower", () => {
    expect(nativeContextLength(QWEN36_27B_INFO)).toBe(262_144);
    const noArch = { ...QWEN36_27B_INFO };
    delete noArch["general.architecture"];
    expect(nativeContextLength(noArch)).toBe(262_144);
  });
});

describe("chooseContext", () => {
  const base = { gpu: RTX_5090, headroomBytes: EMBEDDER_VRAM };

  it("27B on a 32 GB card: the largest 8k multiple that fits, well under the spilling native 262k", () => {
    const choice = chooseContext({
      ...base, nativeMax: 262_144, weightsBytes: WEIGHTS_27B, kvBytesPerToken: kvCacheCost(QWEN36_27B_INFO)!.bytesPerToken,
    });
    expect(choice).toMatchObject({ numCtx: 172_032, reason: "fits_gpu" });
    expect(choice.numCtx! % 8192).toBe(0);
    expect(choice.estimatedBytes!).toBeLessThanOrEqual(choice.budgetBytes!);
  });

  it("8B on a 32 GB card: its whole native 40,960", () => {
    expect(chooseContext({
      ...base, nativeMax: 40_960, weightsBytes: WEIGHTS_8B, kvBytesPerToken: kvCacheCost(QWEN3_8B_INFO)!.bytesPerToken,
    })).toMatchObject({ numCtx: 40_960, reason: "native_max_fits" });
  });

  it("a sliding-window model gets the context its real cache leaves room for (muse-glimmer-1.5:30b, 163,840 until 2026-12-28)", () => {
    const { bytesPerToken, fixedBytes } = kvCacheCost(MUSE_GLIMMER_30B_INFO)!;
    const muse = { ...base, nativeMax: 1_048_576, weightsBytes: WEIGHTS_MUSE_30B, kvBytesPerToken: bytesPerToken };
    const choice = chooseContext({ ...muse, kvFixedBytes: fixedBytes });
    expect(choice).toMatchObject({ numCtx: 630_784, reason: "fits_gpu" });
    expect(choice.estimatedBytes!).toBeLessThanOrEqual(choice.budgetBytes!);
    // What the windows hold is part of the estimate, not a rounding error.
    expect(choice.estimatedBytes! - chooseContext({ ...muse, nativeMax: 630_784 }).estimatedBytes!).toBe(fixedBytes);
  });

  // Ollama's log for muse-glimmer-1.5:30b, MiB: the KV cache of its full
  // layers, and the compute buffer each of its two contexts holds.
  it.each([
    [376_832, 4_784, 521.52], [483_328, 6_136, 625.52], [532_480, 6_760, 673.52], [630_784, 8_008, 769.52], [688_128, 8_736, 825.52],
  ])("covers what growing from 368,640 to %i tokens really took (2026-12-28)", (ctx, kvMib, computeMib) => {
    const { bytesPerToken, fixedBytes } = kvCacheCost(MUSE_GLIMMER_30B_INFO)!;
    const estimated = (n: number) => estimateResidentBytes(WEIGHTS_MUSE_30B, bytesPerToken, n, fixedBytes);
    const real = (kvMib - 4_680 + 2 * (computeMib - 513.52)) * 1024 ** 2;
    expect(estimated(ctx) - estimated(368_640)).toBeGreaterThanOrEqual(real);
  });

  it("leaves room for the background models LAX keeps loaded", () => {
    const withClassifier = chooseContext({
      gpu: RTX_5090, headroomBytes: EMBEDDER_VRAM + 4_100_000_000,
      nativeMax: 262_144, weightsBytes: WEIGHTS_27B, kvBytesPerToken: 65_536,
    });
    expect(withClassifier.numCtx).toBe(114_688);
  });

  describe("a model built with a num_ctx (qwen3.8:27b-172k on the 5090, measured 2026-10-28)", () => {
    // The tag's own /api/tags size, KV per token and embedder headroom from the
    // live sizing record; the auto-fit gave 147,456 with this exact budget.
    const q38 = { gpu: RTX_5090, headroomBytes: 1_004_423_240, nativeMax: 262_144, weightsBytes: 17_741_872_135, kvBytesPerToken: 69_632 };

    it("keeps the safety margin: the declared 172,032 fits only the bare card, so it runs at the auto-fit 147,456", () => {
      // At 172,032 it paged to system memory once the embedder and the voice
      // sidecars shared the card: 21 tok/s instead of ~120 (2026-11-03).
      expect(chooseContext({ ...q38, declaredCtx: 172_032 })).toMatchObject({ numCtx: 147_456, reason: "fits_gpu" });
      expect(chooseContext(q38)).toMatchObject({ numCtx: 147_456, reason: "fits_gpu", budgetBytes: 29_767_402_629 });
    });

    it("runs a declared window that fits inside the margin as declared", () => {
      expect(chooseContext({ ...q38, declaredCtx: 131_072 })).toMatchObject({ numCtx: 131_072, reason: "declared_fits", budgetBytes: 29_767_402_629 });
    });

    it("falls back to the auto-fit when the declared window would spill", () => {
      expect(chooseContext({ ...q38, declaredCtx: 262_144 })).toMatchObject({ numCtx: 147_456, reason: "fits_gpu" });
    });

    it("never runs past the native window, and ignores a declared size under the floor", () => {
      const big = { name: "NVIDIA RTX PRO 6000", totalBytes: 96 * 1024 ** 3, source: "measured" as const };
      expect(chooseContext({ ...q38, gpu: big, declaredCtx: 1_048_576 })).toMatchObject({ numCtx: 262_144, reason: "declared_fits" });
      expect(chooseContext({ ...q38, declaredCtx: 16_384 })).toMatchObject({ numCtx: 147_456, reason: "fits_gpu" });
    });
  });

  it("never sizes up without a VRAM figure", () => {
    expect(chooseContext({ nativeMax: 262_144, weightsBytes: WEIGHTS_27B, kvBytesPerToken: 65_536, gpu: null, headroomBytes: 0 }))
      .toEqual({ numCtx: null, reason: "gpu_unknown", estimatedBytes: null, budgetBytes: null });
  });

  it("keeps the runtime default when model facts are missing", () => {
    expect(chooseContext({ ...base, nativeMax: 262_144, weightsBytes: null, kvBytesPerToken: 65_536 }).reason).toBe("model_info_incomplete");
    expect(chooseContext({ ...base, nativeMax: null, weightsBytes: WEIGHTS_27B, kvBytesPerToken: 65_536 }).reason).toBe("model_info_incomplete");
  });

  it("keeps the runtime default below the floor", () => {
    expect(chooseContext({ ...base, nativeMax: 8_192, weightsBytes: 1e9, kvBytesPerToken: 1000 }))
      .toMatchObject({ numCtx: null, reason: "native_below_floor" });
    const small = { name: "GTX", totalBytes: 12 * 1024 ** 3, source: "measured" as const };
    expect(chooseContext({ gpu: small, headroomBytes: 0, nativeMax: 262_144, weightsBytes: WEIGHTS_27B, kvBytesPerToken: 65_536 }))
      .toMatchObject({ numCtx: null, reason: "gpu_too_small" });
  });

  it("never exceeds the native window, never goes under the floor", () => {
    for (const total of [16, 24, 32, 48, 80, 192]) {
      const gpu = { name: "g", totalBytes: total * 1024 ** 3, source: "measured" as const };
      const c = chooseContext({ gpu, headroomBytes: 0, nativeMax: 262_144, weightsBytes: WEIGHTS_27B, kvBytesPerToken: 65_536 });
      if (c.numCtx !== null) {
        expect(c.numCtx).toBeLessThanOrEqual(262_144);
        expect(c.numCtx).toBeGreaterThanOrEqual(CONTEXT_FLOOR);
      }
    }
  });
});

describe("chooseContext: a model past the GPU is sized over GPU + system memory", () => {
  // Qwen4 35B-A3B Q4_K_M on this 5090 with 64 GB of RAM, as Ollama reported it
  // (2026-12-10): 38.2 GB of weights against a 30.1 GB GPU budget. It ran at
  // 253,952 until its index keys were costed (kv-cache-cost.ts).
  const GIB = 1024 ** 3;
  const qwen4 = { nativeMax: 1_048_576, weightsBytes: 38_207_468_065, kvBytesPerToken: kvCacheCost(QWEN4_35B_A3B_INFO)!.bytesPerToken };
  const RAM_64 = 68_321_767_424;
  const onCard = (gb: number) => ({ name: "g", totalBytes: gb * GIB, source: "measured" as const });

  it("gives Qwen4 on a 5090 a large window instead of the runtime default", () => {
    expect(chooseContext({ ...qwen4, gpu: RTX_5090, headroomBytes: 624_678_665 }))
      .toMatchObject({ numCtx: null, reason: "gpu_too_small" });
    const c = chooseContext({ ...qwen4, gpu: RTX_5090, headroomBytes: 624_678_665, ramTotalBytes: RAM_64 });
    expect(c).toMatchObject({ numCtx: 196_608, reason: "sized_with_ram" });
    // The cache stays within a fifth of the GPU budget, so the weights keep most of the card.
    expect(c.numCtx! * qwen4.kvBytesPerToken * 1.05).toBeLessThanOrEqual(0.2 * 30_147_147_204);
  });

  it("honors the window the model was built with when memory holds it", () => {
    expect(chooseContext({ ...qwen4, gpu: RTX_5090, headroomBytes: 0, ramTotalBytes: RAM_64, declaredCtx: 131_072 }))
      .toMatchObject({ numCtx: 131_072, reason: "sized_with_ram" });
    expect(chooseContext({ ...qwen4, gpu: onCard(8), headroomBytes: 0, ramTotalBytes: 48 * GIB, declaredCtx: 1_048_576 }).numCtx)
      .toBeLessThan(1_048_576);
  });

  it("grows with the card and the memory, and never sizes past what both hold", () => {
    let last = 0;
    for (const gb of [8, 12, 16, 24, 32]) {
      const c = chooseContext({ ...qwen4, gpu: onCard(gb), headroomBytes: 0, ramTotalBytes: 64 * GIB });
      expect(c.reason).toBe("sized_with_ram");
      expect(c.numCtx!).toBeGreaterThanOrEqual(Math.max(last, CONTEXT_FLOOR));
      expect(c.estimatedBytes!).toBeLessThanOrEqual(c.budgetBytes!);
      last = c.numCtx!;
    }
  });

  it("keeps the runtime default when memory cannot hold the model and the floor", () => {
    expect(chooseContext({ ...qwen4, gpu: onCard(12), headroomBytes: 0, ramTotalBytes: 32 * GIB }))
      .toMatchObject({ numCtx: null, reason: "gpu_too_small" });
  });

  it("sizes from system memory alone when there is no GPU reading", () => {
    const c = chooseContext({ nativeMax: 40_960, weightsBytes: WEIGHTS_8B, kvBytesPerToken: 147_456, gpu: null, headroomBytes: 0, ramTotalBytes: 32 * GIB });
    expect(c).toMatchObject({ reason: "sized_with_ram" });
    expect(c.numCtx!).toBeGreaterThanOrEqual(CONTEXT_FLOOR);
    expect(c.numCtx!).toBeLessThanOrEqual(40_960);
  });

  it("does not count unified memory twice", () => {
    const mac = { name: "Apple M3", totalBytes: 24 * GIB, source: "estimated" as const };
    expect(chooseContext({ ...qwen4, gpu: mac, headroomBytes: 0, ramTotalBytes: 32 * GIB }))
      .toMatchObject({ numCtx: null, reason: "gpu_too_small" });
  });

  it("leaves a model that fits the GPU exactly as before", () => {
    const fits = { nativeMax: 262_144, weightsBytes: WEIGHTS_27B, kvBytesPerToken: 65_536, gpu: RTX_5090, headroomBytes: EMBEDDER_VRAM };
    expect(chooseContext({ ...fits, ramTotalBytes: RAM_64 })).toEqual(chooseContext(fits));
  });
});

describe("residency observation helpers", () => {
  const ps = {
    models: [
      { name: "qwen3.6:27b", model: "qwen3.6:27b", size: 33_200_000_000, size_vram: 28_400_000_000, context_length: 262_144 },
      { name: "mxbai-embed-large:latest", size: 618_387_209, size_vram: 618_387_209 },
    ],
  };

  it("parses /api/ps rows and matches the default tag", () => {
    const rows = parsePsRows(ps)!;
    expect(rows).toHaveLength(2);
    expect(findPsRow(rows, "mxbai-embed-large")?.sizeVramBytes).toBe(618_387_209);
    expect(findPsRow(rows, "qwen3.6:27b")?.contextLength).toBe(262_144);
    expect(parsePsRows({ nope: 1 })).toBeNull();
  });

  it("counts a real spill and ignores a sliver kept host-side", () => {
    const rows = parsePsRows(ps)!;
    expect(spillBytes(rows[0])).toBe(4_800_000_000);
    expect(spillBytes({ name: "m", sizeBytes: 20e9, sizeVramBytes: 20e9 - 50e6, contextLength: 1 })).toBe(0);
  });

  it("steps down by the spill's worth of KV in one move, at least a notch", () => {
    // The measured 262k spill: 4.8 GB over. One decisive step, not 8k at a time.
    expect(steppedDownContext(262_144, 4_800_000_000, 65_536)).toBe(188_416);
    expect(steppedDownContext(65_536, 1, 65_536)).toBe(57_344);
    expect(steppedDownContext(CONTEXT_FLOOR, 1e9, 65_536)).toBeNull();
  });
});

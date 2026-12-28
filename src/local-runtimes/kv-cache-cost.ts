/**
 * What a model's KV cache costs, read from the GGUF metadata /api/show returns.
 *
 * Every attention layer keeps kv_heads x (key + value) elements per cell of its
 * cache, but not every layer keeps a cell per token of context. This walks the
 * layers the way llama.cpp allocates them (llama-kv-cache-iswa.cpp,
 * llama-memory-hybrid-idx.cpp and src/models/*.cpp, read at 5f73971):
 *
 *   full attention     a cell per token of num_ctx: bytesPerToken
 *   sliding window     a cell per token of the window and one batch, however
 *                      large num_ctx is: fixedBytes
 *   recurrent          no KV at all (a hybrid's state is a few MB in total)
 *   shared             reads another layer's cache and keeps none
 *   sparse attention   its layers also keep index keys, a cell per token
 *
 * Until 2026-12-28 sliding-window layers were costed as full attention, "an
 * overestimate, never one that spills". For muse-glimmer-1.5:30b, windowed on
 * 39 of 52 layers, it was four times the real cost (53,248 B/token against the
 * 13,312 Ollama allocated), which cut its window to the 32,768 floor and then
 * asked for 7 GB of free VRAM to give back what needs 1.7. The index keys were
 * not costed at all: Qwen4 35B-A3B allocates 28,160 B/token, not 22,528.
 *
 * What the metadata cannot settle is costed as full attention: a smaller
 * window than would fit, never one that spills. So are MLA latents (deepseek2).
 */

export interface KvCacheCost {
  /** Bytes each token of num_ctx adds. */
  bytesPerToken: number;
  /** Bytes the sliding-window layers hold at any num_ctx. */
  fixedBytes: number;
}

/** Cells a sliding-window cache keeps past its window: one prompt batch
 *  (ubatch). Ollama starts its runner with 512 or 1,024. */
const WINDOW_BATCH_CELLS = 1_024;

/**
 * Architectures whose files need not say which layers slide, with the layout
 * llama.cpp gives them (load_swa_pattern in src/models/<arch>.cpp): one layer
 * in `period` attends in full, the last of each group or, `fullFirst`, the
 * first. `window` is the engine's own when the file names none.
 *
 * An architecture that declares a window but is not here, and lists no
 * per-layer pattern, is costed as full attention: the engine ignores the
 * window of some (phi3), and caches every token.
 */
const SLIDING_LAYOUTS: Readonly<Record<string, { period: number; fullFirst?: true; window?: number }>> = {
  "afmoe": { period: 4 },
  "cohere2": { period: 4 },
  "cohere2moe": { period: 4, fullFirst: true },
  "ergo": { period: 4 },
  "exaone-moe": { period: 4 },
  "exaone4": { period: 4 },
  "gemma2": { period: 2, window: 4_096 },
  "gemma3": { period: 6 },
  "gemma3n": { period: 5 },
  "gpt-oss": { period: 2 },
  "laguna": { period: 4, fullFirst: true },
  "limite": { period: 4 },
  "llama4": { period: 4, window: 8_192 },
  "mellum": { period: 4 },
  "muse-glimmer": { period: 4 },
  "olmo2": { period: 4 },
  "plamo3": { period: 8 },
  "quark": { period: 4 },
  "ricursive": { period: 5 },
  "smallthinker": { period: 4, fullFirst: true },
};

/** Index keys a sparse-attention layer caches per token: the raw key and what
 *  the engine pools from it. Three is the most it keeps for any architecture
 *  (indexer_kpool_row in llama-hparams.h); qwen4exp keeps two. */
const INDEX_KEYS_PER_TOKEN = 3;
const INDEX_KEYS_PER_TOKEN_BY_ARCH: Readonly<Record<string, number>> = { qwen4exp: 2 };

/** Bytes per KV-cache element for OLLAMA_KV_CACHE_TYPE values (ggml block
 *  sizes: q8_0 is 34 bytes per 32 elements, q4_0 18 per 32). Unknown -> f16. */
function kvBytesPerElement(cacheType: string | null | undefined): number {
  switch ((cacheType ?? "f16").toLowerCase()) {
    case "f32": return 4;
    case "q8_0": return 34 / 32;
    case "q4_0": return 18 / 32;
    default: return 2;
  }
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function numOrList(v: unknown): number | number[] | null {
  if (Array.isArray(v)) return v.every((x) => num(x) !== null) ? (v as number[]) : null;
  return num(v);
}

/** A per-layer yes/no list covering every layer, or null. */
function layerFlags(v: unknown, blocks: number): boolean[] | null {
  return Array.isArray(v) && v.length >= blocks ? v.slice(0, blocks).map((x) => x === true || x === 1) : null;
}

/** The architecture prefix of the model_info keys ("qwen3", "qwen35", "llama"). */
export function modelArchitecture(info: Record<string, unknown>): string | null {
  const declared = info["general.architecture"];
  if (typeof declared === "string" && declared) return declared;
  const key = Object.keys(info).find((k) => /^[^.]+\.block_count$/.test(k));
  return key ? key.slice(0, key.indexOf(".")) : null;
}

/** Which layers slide, and over how many tokens; null when none does or the
 *  metadata and the engine's own layouts cannot say. */
function slidingLayers(info: Record<string, unknown>, arch: string, blocks: number): { slides: boolean[]; window: number } | null {
  const layout = SLIDING_LAYOUTS[arch];
  const window = num(info[`${arch}.attention.sliding_window`]) ?? layout?.window ?? 0;
  if (window <= 0) return null;
  const pattern = info[`${arch}.attention.sliding_window_pattern`];
  const listed = layerFlags(pattern, blocks);
  if (listed) return { slides: listed, window };
  if (!layout) return null;
  const period = num(pattern) ?? layout.period;
  if (period < 1) return null;
  const full = layout.fullFirst ? 0 : period - 1;
  return { slides: Array.from({ length: blocks }, (_, i) => i % period !== full), window };
}

/** Which layers of a hybrid model are recurrent and keep no KV. */
function recurrentLayers(info: Record<string, unknown>, arch: string, blocks: number, kvHeadsListed: boolean): (layer: number) => boolean {
  const listed = layerFlags(info[`${arch}.attention.recurrent_layers`], blocks);
  if (listed) return (layer) => listed[layer];
  // A per-layer head list already holds 0 for a recurrent layer; a scalar head
  // count on a hybrid model means only every Nth layer attends.
  const interval = num(info[`${arch}.full_attention_interval`]);
  if (kvHeadsListed || !interval || interval <= 1) return () => false;
  return (layer) => layer % interval !== 0;
}

/** What the KV cache of the model `info` describes costs, or null when the
 *  metadata lacks the keys to say. */
export function kvCacheCost(info: Record<string, unknown>, cacheType?: string | null): KvCacheCost | null {
  const arch = modelArchitecture(info);
  if (!arch) return null;
  const fact = (key: string) => num(info[`${arch}.${key}`]);
  const blocks = fact("block_count");
  const kvHeads = numOrList(info[`${arch}.attention.head_count_kv`]);
  if (blocks === null || blocks === 0 || kvHeads === null) return null;
  const heads = numOrList(info[`${arch}.attention.head_count`]);
  const maxHeads = Array.isArray(heads) ? Math.max(...heads) : heads;
  const embedding = fact("embedding_length");
  const keyLen = fact("attention.key_length") ?? (embedding !== null && maxHeads ? embedding / maxHeads : null);
  const valueLen = fact("attention.value_length") ?? keyLen;
  if (keyLen === null || valueLen === null) return null;
  const slidingHead = (fact("attention.key_length_swa") ?? keyLen) + (fact("attention.value_length_swa") ?? valueLen);
  const indexKey = (fact("attention.indexer.key_length") ?? 0) * (INDEX_KEYS_PER_TOKEN_BY_ARCH[arch] ?? INDEX_KEYS_PER_TOKEN);

  const sliding = slidingLayers(info, arch, blocks);
  const isRecurrent = recurrentLayers(info, arch, blocks, Array.isArray(kvHeads));
  // The last `shared_kv_layers` layers read the cache of an earlier one.
  const ownCache = blocks - (fact("attention.shared_kv_layers") ?? 0);
  let perToken = 0;
  let perWindowCell = 0;
  for (let layer = 0; layer < ownCache; layer++) {
    const layerHeads = Array.isArray(kvHeads) ? kvHeads[layer] ?? 0 : kvHeads;
    if (layerHeads === 0 || isRecurrent(layer)) continue;
    if (sliding?.slides[layer]) perWindowCell += layerHeads * slidingHead;
    else perToken += layerHeads * (keyLen + valueLen) + indexKey;
  }
  const bytes = kvBytesPerElement(cacheType);
  return {
    bytesPerToken: Math.round(perToken * bytes),
    fixedBytes: sliding ? Math.round(perWindowCell * bytes * (sliding.window + WINDOW_BATCH_CELLS)) : 0,
  };
}

/**
 * Whether this machine's GPU has room for a second context of the loaded
 * local model, so the owner's chat could get a slot of its own during a build
 * (owner, 2026-12-14: LAX checks the room itself, never the owner). Ollama
 * fixes its slot count when it starts (`OLLAMA_NUM_PARALLEL`), and a slot
 * holds a whole context of its own (Ollama's FAQ: four parallel requests at a
 * 2K context allocate 8K), so a second slot costs one more context's KV cache
 * at the size the model is loaded at.
 *
 * Measured facts only: the model's own KV bytes per token and loaded context
 * (context sizing), the GPU's total and what every program on it holds now,
 * with the model loaded (/api/ps). Anything unmeasured says nothing. LM Studio
 * gives no KV figure and loads four slots by default, so it is not advised on.
 */

import { contextSizingRecord, sizingRoot } from "./context-sizing.js";
import { contextBytesPerToken, findPsRow, parsePsRows, safetyMarginBytes } from "./context-sizing-core.js";
import { readPs } from "./context-sizing-adapt.js";
import { readGpuUsedBytes } from "./gpu-memory.js";
import { ollamaParallelFromEnv, runtimeProduct } from "./local-runtime-slots.js";
import type { LocalRuntimeInfo } from "./types.js";

export interface AdviceDeps {
  ps: (root: string) => Promise<unknown>;
  gpuUsed: () => Promise<number | null>;
  parallel: () => number;
}

const said = new Set<string>();

/** The one setting to change, once per model per run of LAX; null when a
 *  second slot would not fit, is already there, or cannot be measured. */
export async function secondSlotAdvice(rt: LocalRuntimeInfo, model: string, deps: Partial<AdviceDeps> = {}): Promise<string | null> {
  if (runtimeProduct(rt) !== "Ollama" || (deps.parallel ?? ollamaParallelFromEnv)() > 1) return null;
  const key = `${rt.endpoint.baseUrl}|${model}`;
  if (said.has(key)) return null;
  const record = contextSizingRecord(rt.endpoint.baseUrl, model);
  if (!record?.gpu || record.gpu.source !== "measured" || record.kvBytesPerToken === null) return null;
  try {
    const rows = parsePsRows(await (deps.ps ?? readPs)(sizingRoot(rt.endpoint.baseUrl)));
    const loaded = rows ? findPsRow(rows, model) : null;
    const ctx = loaded?.contextLength ?? null;
    if (!loaded || ctx === null) return null;
    const used = await (deps.gpuUsed ?? readGpuUsedBytes)();
    if (used === null) return null;
    const free = record.gpu.totalBytes - used;
    const secondContext = (record.kvFixedBytes ?? 0) + ctx * contextBytesPerToken(record.kvBytesPerToken);
    if (free < secondContext + safetyMarginBytes(record.gpu.totalBytes)) return null;
    said.add(key);
    return `Your GPU has room for a second ${model} context of ${ctx.toLocaleString("en-US")} tokens ` +
      `(${(secondContext / 1e9).toFixed(1)} GB of ${(free / 1e9).toFixed(1)} GB free). ` +
      `Set OLLAMA_NUM_PARALLEL=2 and restart Ollama, and your chat gets a slot of its own during builds ` +
      `instead of waiting for the build's current model call.`;
  } catch {
    return null;
  }
}

export function _resetSecondSlotAdviceForTests(): void {
  said.clear();
}

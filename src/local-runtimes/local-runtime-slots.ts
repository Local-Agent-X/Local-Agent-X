/**
 * How many model calls a local runtime serves at once, read from the runtime
 * where it says, for the GPU's slot gate (gpu-slots.ts). LAX never starts or
 * reconfigures a runtime: it reads what it runs with.
 *
 * - Ollama: no API reports it. `OLLAMA_NUM_PARALLEL` fixes it when Ollama
 *   starts; when it is set in the environment LAX shares with it (the user's
 *   environment on this machine), that number; otherwise Ollama's documented
 *   default for its CUDA and CPU backends, one. (On Apple's MLX backend Ollama
 *   picks a number from memory that it does not report: one is the count that
 *   is never wrong, since a call LAX holds back only waits.)
 * - LM Studio: `GET /api/v1/models` gives a loaded instance's
 *   `config.parallel`, "the maximum number of parallel predictions the
 *   instance can handle" (its docs). Its API cannot set it.
 * - llama.cpp's server: `GET /props` gives `total_slots`.
 * - vLLM and any other OpenAI-compatible server: no endpoint reports a count,
 *   so one.
 */

import { createLogger } from "../logger.js";
import { getRuntimeForModel } from "./cache.js";
import { takeModelSlot, type TakeSlotOptions } from "./gpu-slots.js";
import type { LocalRuntimeInfo } from "./types.js";

const logger = createLogger("local-runtimes.slots");

export type RuntimeProduct = "Ollama" | "LM Studio" | "llama.cpp" | "vLLM" | "other";

/** Where each runtime's slot count comes from. A product added here without
 *  a decision fails `local-runtime-slots.test.ts`. */
export const SLOT_COUNT_SOURCE: Record<RuntimeProduct, string> = {
  "Ollama": "OLLAMA_NUM_PARALLEL in the shared environment, else 1",
  "LM Studio": "GET /api/v1/models: loaded_instances[].config.parallel",
  "llama.cpp": "GET /props: total_slots",
  "vLLM": "not reported: 1",
  "other": "not reported: 1",
};

export function runtimeProduct(rt: Pick<LocalRuntimeInfo, "kind" | "label">): RuntimeProduct {
  if (rt.kind === "ollama") return "Ollama";
  const label = rt.label.toLowerCase();
  if (label.includes("lm studio")) return "LM Studio";
  if (label.includes("llama.cpp") || label.includes("llama-server")) return "llama.cpp";
  if (label.includes("vllm")) return "vLLM";
  return "other";
}

const READ_EVERY_MS = 60_000;
const cache = new Map<string, { slots: number; at: number }>();

export function ollamaParallelFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env.OLLAMA_NUM_PARALLEL ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

async function readJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
  if (!res.ok) return null;
  return res.json();
}

export function lmStudioParallel(body: unknown, model: string): number | null {
  const models = (body as { models?: unknown })?.models;
  if (!Array.isArray(models)) return null;
  const entry = models.find((m) => (m as { key?: unknown })?.key === model) as { loaded_instances?: unknown } | undefined;
  const inst = Array.isArray(entry?.loaded_instances) ? entry.loaded_instances[0] as { config?: { parallel?: unknown } } : undefined;
  const n = inst?.config?.parallel;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** Whether LM Studio has `model` loaded; null when its list does not say
 *  (another runtime, an unknown model, an unreadable answer). */
export function lmStudioLoaded(body: unknown, model: string): boolean | null {
  const models = (body as { models?: unknown })?.models;
  if (!Array.isArray(models)) return null;
  const entry = models.find((m) => (m as { key?: unknown })?.key === model) as { loaded_instances?: unknown } | undefined;
  return Array.isArray(entry?.loaded_instances) ? entry.loaded_instances.length > 0 : null;
}

/** LM Studio's own answer to whether `model` is loaded at `root`. Never throws. */
export async function lmStudioModelLoaded(root: string, model: string): Promise<boolean | null> {
  try {
    return lmStudioLoaded(await readJson(`${root.replace(/\/+$/, "")}/api/v1/models`), model);
  } catch {
    return null;
  }
}

export function llamaCppSlots(body: unknown): number | null {
  const n = (body as { total_slots?: unknown })?.total_slots;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

/** The runtime's slot count for `model`; 1 when it cannot be read. Never throws. */
export async function runtimeSlots(rt: LocalRuntimeInfo, model: string, now: () => number = Date.now): Promise<number> {
  const product = runtimeProduct(rt);
  if (product === "Ollama") return ollamaParallelFromEnv();
  if (product !== "LM Studio" && product !== "llama.cpp") return 1;
  const key = `${rt.endpoint.baseUrl}|${model}`;
  const hit = cache.get(key);
  if (hit && now() - hit.at < READ_EVERY_MS) return hit.slots;
  let slots = 1;
  try {
    slots = product === "LM Studio"
      ? lmStudioParallel(await readJson(`${rt.endpoint.baseUrl}/api/v1/models`), model) ?? 1
      : llamaCppSlots(await readJson(`${rt.endpoint.baseUrl}/props`)) ?? 1;
  } catch (e) {
    logger.debug(`${product} slot count unreadable at ${rt.endpoint.baseUrl}: ${(e as Error).message}`);
  }
  cache.set(key, { slots, at: now() });
  return slots;
}

/** A slot for a call to `model` at `baseUrl`, sized by the runtime that serves
 *  it (one when no discovered runtime does). */
/** How many calls the runtime serving `model` takes at once; 1 when unknown. */
export async function slotsForModel(model: string): Promise<number> {
  const rt = getRuntimeForModel(model);
  return rt ? runtimeSlots(rt, model) : 1;
}

export async function takeSlotForModel(o: Omit<TakeSlotOptions, "slots"> & { model: string }): Promise<(() => void) | null> {
  const rt = getRuntimeForModel(o.model);
  const slots = rt ? await runtimeSlots(rt, o.model) : 1;
  return takeModelSlot({ ...o, slots });
}

export function _resetRuntimeSlotsForTests(): void {
  cache.clear();
}

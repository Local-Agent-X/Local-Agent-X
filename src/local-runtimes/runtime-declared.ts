/**
 * What the discovered runtimes say about each local model, for the settings a
 * model with no profile would otherwise get by guess: how big it is
 * (model-tiers.ts) and whether it thinks (context-manager/output-reserve.ts).
 * A profile still outranks all of it.
 *
 * Written by cache.ts on every sweep and read by model id. A leaf: cache.ts
 * imports the tier classifier, so the classifier cannot read the cache.
 */
import type { LocalModel, LocalRuntimeInfo, RuntimeSampling } from "./types.js";

type Declared = Pick<LocalModel, "parameterCount" | "thinking">;
let declared = new Map<string, Declared>();

/** The first runtime serving an id answers for it, as getRuntimeForModel does. */
export function noteRuntimeDeclarations(runtimes: readonly LocalRuntimeInfo[] | null): void {
  const next = new Map<string, Declared>();
  for (const rt of runtimes ?? []) for (const m of rt.models) if (!next.has(m.id)) next.set(m.id, m);
  declared = next;
}

/** The model's size in parameters as its runtime reports it, or null. */
export function runtimeParameterCount(model: string): number | null {
  return declared.get(model)?.parameterCount ?? null;
}

/** Whether the runtime says the model can think: any level but off. */
export function runtimeSaysItThinks(model: string): boolean {
  return declared.get(model)?.thinking?.values.some((v) => v !== false && v !== "off") ?? false;
}

const PARAMETER_FIELDS: Record<keyof RuntimeSampling, { modelfile: string; gguf: string }> = {
  temperature: { modelfile: "temperature", gguf: "temp" },
  topP: { modelfile: "top_p", gguf: "top_p" },
  topK: { modelfile: "top_k", gguf: "top_k" },
  minP: { modelfile: "min_p", gguf: "min_p" },
  repeatPenalty: { modelfile: "repeat_penalty", gguf: "penalty_repeat" },
  presencePenalty: { modelfile: "presence_penalty", gguf: "penalty_present" },
};

/**
 * The sampling a model's author recommends, from Ollama's /api/show: the
 * Modelfile's `parameters` text, and for a field it leaves out the model file's
 * own `general.sampling.*` metadata. A GGUF pulled straight from Hugging Face
 * has no Modelfile parameters, so without the metadata it ran at Ollama's
 * generic defaults. A field neither states is absent.
 */
export function parseSampling(parameters: unknown, modelInfo: unknown): RuntimeSampling {
  const text = typeof parameters === "string" ? parameters : "";
  const info = (modelInfo && typeof modelInfo === "object" ? modelInfo : {}) as Record<string, unknown>;
  const out: RuntimeSampling = {};
  for (const [field, names] of Object.entries(PARAMETER_FIELDS) as [keyof RuntimeSampling, { modelfile: string; gguf: string }][]) {
    const stated = new RegExp(`^${names.modelfile}\\s+(\\S+)\\s*$`, "m").exec(text)?.[1] ?? info[`general.sampling.${names.gguf}`];
    const value = stated === undefined || stated === "" ? NaN : Number(stated);
    if (Number.isFinite(value) && value >= 0) out[field] = value;
  }
  return out;
}

/**
 * Did a local runtime answer only part of a one-shot prompt?
 *
 * Ollama fits an oversized prompt into its window by dropping the FRONT
 * (the instructions go first), answers with HTTP 200, and leaves only its
 * prompt count to tell: more prompt tokens than the window it ran at
 * (canonical-loop's request preflight, measured on Ollama 0.34.2). An answer
 * to the tail of a prompt is not an answer to the prompt, so the caller
 * discards it. The same count is read from every OpenAI-compatible runtime
 * (LM Studio, llama.cpp, vLLM) and hosted API: one that refuses an oversized
 * prompt with an error never reaches this, and one that cuts it reports the
 * count here. LM Studio's docs do not say which it does (worker-parity.md,
 * chunk 16), so it is checked rather than assumed.
 *
 * The window is the one this call sent (Ollama's num_ctx), else the window
 * the runtime reported or the pinned table holds. A guessed window claims
 * nothing: a guard acts on a measurement, never an estimate.
 */
import { createLogger } from "../logger.js";
import { resolveContextWindow } from "../context-manager/model-windows.js";

const logger = createLogger("llm-dispatch");

/** The window `promptTokens` overflowed, or null when the prompt fit or no
 *  window was measured. Logs the cut. */
export function promptCutToFit(model: string, promptTokens: number | undefined, sentWindow?: number): number | null {
  if (promptTokens === undefined) return null;
  const measured = resolveContextWindow(model);
  const window = sentWindow ?? (measured.provenance === "exact" || measured.provenance === "probed" ? measured.tokens : undefined);
  if (window === undefined || promptTokens <= window) return null;
  logger.warn(`${model}: the prompt was cut to fit (${promptTokens} prompt tokens against a ${window}-token window); its start was dropped, so the answer is discarded`);
  return window;
}

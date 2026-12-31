/**
 * Settle the window a local model is about to run at, before anything sizes
 * against it.
 *
 * Until this runs on a model's first use, resolveContextWindow answers with a
 * guess (the 8,192 floor, or a declared profile). Every step of a turn that
 * sizes the history reads that same number, so the settle must come first:
 * it used to run only when the chat request was about to go out, after the
 * turn's history checkpoint had already been cut against the floor
 * (2026-12-11, qwen4:35b-a3b first use: 254 messages summarized down to a
 * tail of 8 for a model that serves 253,952 tokens; the window was decided
 * 0.3 s later).
 *
 *   Ollama        the context-sizing decision (context-sizing.ts), smaller
 *                 while other programs need the GPU (context-sizing-tenants.ts):
 *                 the num_ctx every request carries and the window reported
 *                 to compaction, preflight and the meter
 *   every kind    a re-probe of a window discovery recorded as unknown
 *                 (LM Studio, vLLM, llama.cpp report theirs once loaded).
 *                 LAX does not size those: the window is fixed when the
 *                 runtime loads the model, no request can change it, and none
 *                 reports KV cost, so there is no size here to step down or
 *                 give back
 *
 * Cheap to repeat: a decision checked in the last five minutes answers from
 * memory, and the re-probe no-ops once the window is known. Never throws.
 */
import type { LocalRuntimeInfo } from "./types.js";
import { getLocalRuntimes, getRuntimeForModel, refreshLocalRuntimes, reprobeLocalModelWindow } from "./cache.js";
import { settledContext } from "./context-sizing-tenants.js";

/** Longest a turn waits on a context decision (/api/version, /api/tags,
 *  nvidia-smi, and /api/show when nothing is on file). A slow runtime is
 *  sized for the next turn, not this one. */
export const CONTEXT_DECISION_WAIT_MS = 3_000;

/** The runtime serving `model`, with its window settled; null when no
 *  discovered runtime serves it. */
export async function settleLocalModelWindow(model: string): Promise<LocalRuntimeInfo | null> {
  let rt = getRuntimeForModel(model);
  if (!rt && getLocalRuntimes() === null) {
    // Boot race: cache never populated. One awaited sweep, then retry.
    try { await refreshLocalRuntimes(); } catch { /* fall through */ }
    rt = getRuntimeForModel(model);
  }
  if (!rt) return null;
  if (rt.kind === "ollama") {
    await settledContext(rt.endpoint.baseUrl, model, CONTEXT_DECISION_WAIT_MS);
  }
  await reprobeLocalModelWindow(rt.chatBaseUrl, model);
  return rt;
}

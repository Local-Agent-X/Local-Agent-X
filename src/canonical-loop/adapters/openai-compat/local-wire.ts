/**
 * What a local runtime's prompt cache needs from the request: every round of
 * an op must extend the round before it.
 *
 * qwen3.6 (`qwen35`) is a hybrid model, recurrent state on three of every four
 * layers, and a recurrent state cannot be rewound to where two prompts
 * diverge. llama.cpp resumes such a model only from checkpoints it saves near
 * the end of each prompt, so a request that drops or rewrites ANY row near the
 * end of the last one is re-read from token zero ("forcing full prompt
 * re-processing due to lack of cache data", Ollama 0.40.6). A situational
 * digest replaced every round cost exactly that on Terminal-Bench 2.0
 * (2026-10-20): 105,714 tokens, ~48 s, every turn of a long task. The digest
 * is a history row now (turn-loop/digest-row.ts), so the rows extend by
 * themselves; what is left to decide here is the think level.
 */
import type { ThinkingSpec } from "../../../local-runtimes/types.js";

/**
 * Whether this model's think level is part of the prompt the runtime caches.
 * Ollama renders a LEVEL model's level as the first line of the system turn
 * (its qwen38 renderer: "Reasoning effort is set to low. …", likewise xhigh;
 * medium and off add no line), so a level that changes between rounds
 * rewrites token zero and the runtime re-reads the whole prompt. A boolean
 * think model's on/off lands in the assistant prefix at the END, which the
 * cache keeps. Terminal-Bench 2.0 on qwen3.8 27B (2026-10-31): the per-step
 * down-shift to "low" after a file-tool step flipped the level 249 times in
 * 45 tasks, and 154 of those rounds re-read the prompt (2% of same-level
 * rounds did), 71 minutes of prefill in all, 20 of them inside one 60-minute
 * task. So on the local wire a level model keeps the session effort on every
 * step (openai-compat.ts stepHint).
 */
export function thinkLevelInPrompt(thinking: ThinkingSpec | null | undefined): boolean {
  return thinking?.values.some((v) => typeof v === "string") ?? false;
}

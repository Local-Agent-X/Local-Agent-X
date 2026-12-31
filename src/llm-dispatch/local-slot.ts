/**
 * A one-shot call to a local model takes one of the GPU's model-call slots
 * for as long as it runs (local-runtimes/gpu-slots.ts), the same gate the
 * chat and worker turns take, so a judgment or a classifier never jumps the
 * owner's chat and never piles a call into the runtime's own queue. The wait
 * counts against the call's own time budget: a call that cannot get a slot in
 * time is skipped (null), as one that timed out.
 *
 * Before that, a call started outside any turn waits for the model's
 * conversation to go quiet (local-runtimes/conversation-quiet.ts), so it does
 * not replace the prompt the conversation's next turn would reuse. That wait
 * is not the call's: its time budget starts when the hold ends.
 */

import { createLogger } from "../logger.js";
import { getRuntimeConfig } from "../config.js";
import { slotsForModel, takeSlotForModel } from "../local-runtimes/local-runtime-slots.js";
import { sideCallEnded, whenConversationQuiet } from "../local-runtimes/conversation-quiet.js";

const logger = createLogger("llm-dispatch.local-slot");

export async function onLocalModelSlot(
  model: string, baseUrl: string | undefined, timeoutMs: number, run: (remainingMs: number) => Promise<string | null>,
  /** The caller giving the call up, held or waiting for a slot. */
  signal?: AbortSignal,
): Promise<string | null> {
  await whenConversationQuiet(model, await slotsForModel(model), signal);
  const started = Date.now();
  const limit = AbortSignal.timeout(timeoutMs);
  const release = await takeSlotForModel({ baseUrl: baseUrl ?? getRuntimeConfig().ollamaUrl, model, signal: signal ? AbortSignal.any([limit, signal]) : limit });
  if (signal?.aborted) { release?.(); return null; }
  if (!release) {
    logger.info(`${model}: no free GPU slot within ${timeoutMs} ms, call skipped`);
    return null;
  }
  try {
    return await run(Math.max(1_000, timeoutMs - (Date.now() - started)));
  } finally {
    release();
    sideCallEnded(model);
  }
}

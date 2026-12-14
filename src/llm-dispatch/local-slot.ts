/**
 * A one-shot call to a local model takes one of the GPU's model-call slots
 * for as long as it runs (local-runtimes/gpu-slots.ts), the same gate the
 * chat and worker turns take, so a judgment or a classifier never jumps the
 * owner's chat and never piles a call into the runtime's own queue. The wait
 * counts against the call's own time budget: a call that cannot get a slot in
 * time is skipped (null), as one that timed out.
 */

import { createLogger } from "../logger.js";
import { getRuntimeConfig } from "../config.js";
import { takeSlotForModel } from "../local-runtimes/local-runtime-slots.js";

const logger = createLogger("llm-dispatch.local-slot");

export async function onLocalModelSlot(
  model: string, baseUrl: string | undefined, timeoutMs: number, run: (remainingMs: number) => Promise<string | null>,
): Promise<string | null> {
  const started = Date.now();
  const release = await takeSlotForModel({ baseUrl: baseUrl ?? getRuntimeConfig().ollamaUrl, model, signal: AbortSignal.timeout(timeoutMs) });
  if (!release) {
    logger.info(`${model}: no free GPU slot within ${timeoutMs} ms, call skipped`);
    return null;
  }
  try {
    return await run(Math.max(1_000, timeoutMs - (Date.now() - started)));
  } finally {
    release();
  }
}

/**
 * One watcher of every canonical event, any op's: the seam a feed of what the
 * agents are doing reads (mcp-serve/watch-feed.ts), so nothing outside the
 * loop keeps a second record of runs. Fed from projectCanonicalEvent
 * (event-emitter.ts), which a worker process's events reach through the relay
 * too, unlike a terminal observer (state-machine.ts), which runs only in the
 * process that ended the op.
 *
 * Nobody watching is the usual case and costs one check. A leaf, so the loop
 * never imports who watches.
 */
import { createLogger } from "../logger.js";
import type { CanonicalEvent } from "./types.js";

const logger = createLogger("canonical-loop.run-observer");

export type RunObserver = (event: CanonicalEvent) => void;

let observer: RunObserver | null = null;

/** Who hears every canonical event from now on; null for no one. */
export function observeRunEvents(fn: RunObserver | null): void {
  observer = fn;
}

export function recordRunEvent(event: CanonicalEvent): void {
  if (!observer) return;
  // A watcher's failure must never break the loop it watches.
  try { observer(event); } catch (e) { logger.warn(`a run watcher threw on ${event.type}: ${(e as Error).message}`); }
}

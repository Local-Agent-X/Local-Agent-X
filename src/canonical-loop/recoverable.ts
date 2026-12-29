/**
 * What a restart does with an op it finds on disk, asked by the sweep that
 * recovers ops (recovery-sweep.ts) and by whoever holds something for one until
 * then (public/interrupted-messages.ts). One rule: a chat held for an op the
 * sweep passes over stayed held for good.
 */
import { TERMINAL_STATUSES } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";

/** The sweep takes it up: submitted, and stopped on its way. A paused one waits for its owner. */
export function sweepRecovers(op: Op | null | undefined): boolean {
  const c = op?.canonical;
  return c?.flagValue === true && (c.state === "running" || c.state === "cancelling" || c.state === "queued");
}

/** Written, and never handed to the loop: what was to submit it failed, or its
 *  process died first. Nothing will ever run it. */
export function neverSubmitted(op: Op | null | undefined): boolean {
  return !!op && op.canonical?.state === undefined && !TERMINAL_STATUSES.includes(op.status);
}

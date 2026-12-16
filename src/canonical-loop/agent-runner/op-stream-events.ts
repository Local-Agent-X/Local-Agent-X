/**
 * An op's stream chunks as the run's events, on the agent lane (voice turns,
 * spawned agents, cron). Text deltas ride their own bus channel and have no
 * other path to options.onEvent on this runner; chat-runner/event-pump.ts is
 * the chat lane's twin, and every marker it maps is mapped the same way here.
 */
import type { ServerEvent } from "../../types.js";
import { providerSearchEvents } from "../chat-runner/provider-search-events.js";

interface OpStreamChunk {
  delta?: string; replace?: boolean; text?: string; reasoning?: boolean;
  stopped?: boolean; reason?: string; debug?: string; firedBy?: string;
  writing?: string; providerSearch?: unknown;
}

/** The events one chunk becomes: none for an empty or unknown chunk. */
export function opStreamEvents(opId: string, chunk: unknown): ServerEvent[] {
  const c = chunk as OpStreamChunk | null;
  // The model is writing a tool call's arguments: alive, nothing to show yet.
  if (typeof c?.writing === "string") {
    return [{ type: "op_heartbeat", opId, phase: "writing", ...(c.writing ? { activeTool: c.writing } : {}) }];
  }
  // The provider searched the web on its own servers: the tool events the chat
  // lane draws, so a spoken turn says it is searching instead of going quiet
  // while the search runs.
  const searched = providerSearchEvents(c?.providerSearch);
  if (searched) return searched;
  // Out-of-band stop notice (e.g. the degenerate-output stream guard) rides the
  // bus as a marker chunk with no delta; the same `stopped` event the chat lane
  // emits, so voice and spawned agents can react instead of going silent.
  if (c?.stopped === true) {
    return [{
      type: "stopped",
      reason: typeof c.reason === "string" && c.reason.length > 0 ? c.reason : "Stream stopped early.",
      ...(typeof c.debug === "string" ? { debug: c.debug } : {}),
      ...(typeof c.firedBy === "string" ? { firedBy: c.firedBy } : {}),
    }];
  }
  if (c?.replace === true) return [{ type: "stream", replace: true, text: c.text ?? "" }];
  if (c?.reasoning === true) {
    return typeof c.delta === "string" && c.delta.length > 0 ? [{ type: "reasoning", delta: c.delta }] : [];
  }
  return typeof c?.delta === "string" && c.delta.length > 0 ? [{ type: "stream", delta: c.delta }] : [];
}

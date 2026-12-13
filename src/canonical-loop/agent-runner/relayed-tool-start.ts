/**
 * A tool's start, for a run whose tools are dispatched in another process.
 *
 * In this process the tool dispatcher tells the caller's onEvent of each tool
 * it starts (runtime-surface.ts installOpToolRuntime), and the spawned agent's
 * card counts those as its activity. A run placed in the worker process
 * (process-execution-backend.ts) dispatches there, so that never happens: a
 * worker kind's card read "Worker activity 0" through a run of 21 tool calls
 * (2026-12-13), while its tokens ticked. Its canonical events do come back
 * (process-relay-reconcile.ts), so its tool_started becomes the same
 * tool_start here. A run in this process gets null: its dispatcher sent it.
 */

import { readOp } from "../../ops/op-store.js";
import type { ServerEvent } from "../../types/server-events.js";
import { IN_PROCESS_EXECUTION_BACKEND_ID } from "../execution-backend.js";
import type { CanonicalEvent } from "../types.js";

/** Whether `opId` runs its tools outside this process. Read when asked: the
 *  placement is made after the op is submitted, and a recovered op may move. */
export function dispatchesElsewhere(opId: string): boolean {
  const backendId = readOp(opId)?.canonical?.executionPlacement?.backendId;
  return !!backendId && backendId !== IN_PROCESS_EXECUTION_BACKEND_ID;
}

export function relayedToolStart(
  event: CanonicalEvent,
  elsewhere: (opId: string) => boolean = dispatchesElsewhere,
): Extract<ServerEvent, { type: "tool_start" }> | null {
  if (event.type !== "tool_started") return null;
  const tool = (event.body as { tool?: unknown } | null)?.tool;
  if (typeof tool !== "string" || !tool || !elsewhere(event.opId)) return null;
  return { type: "tool_start", toolName: tool, args: null, opId: event.opId, startedAt: Date.parse(event.ts) || Date.now() };
}

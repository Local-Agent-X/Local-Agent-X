/**
 * The tool side's events, for a run whose tools are dispatched in another
 * process.
 *
 * In this process the tool dispatcher hands the caller's onEvent each event
 * it makes (runtime-surface.ts installOpToolRuntime): a tool's start, its
 * progress and end, the files it changed, an approval it asks for, a review
 * or delete notice. A run placed in the worker process
 * (process-execution-backend.ts) dispatches there, and its dispatcher sends
 * them to the run's session instead, which the relay carries back
 * (process-relay-browser.ts, the session-observer target). Nothing handed
 * them on to the caller: a worker kind's card read "Worker activity 0"
 * through a run of 21 tool calls, and its tool ends, file changes and
 * approvals never reached it (worker parity audit, gap 23). The caller of
 * such a run now gets each of them, as a caller in this process does.
 */

import { readOp } from "../../ops/op-store.js";
import { subscribeSessionEvents } from "../../chat-ws/session-event-observers.js";
import type { ServerEvent } from "../../types/server-events.js";
import { IN_PROCESS_EXECUTION_BACKEND_ID } from "../execution-backend.js";

/** What a run's tool dispatcher hands its caller (chat-tool-dispatcher.ts and
 *  tool-execution/). The model's text and usage reach the caller by the run's
 *  own channels, so they are not taken from here twice. */
export const TOOL_SIDE_EVENTS: ReadonlySet<ServerEvent["type"]> = new Set<ServerEvent["type"]>([
  "tool_start", "tool_progress", "tool_end", "file_changes",
  "approval_requested", "review_notice", "delete_notice", "tool_chip",
]);

/** Whether `opId` runs its tools outside this process. Read when asked: the
 *  placement is made after the op is submitted, and a recovered op may move. */
export function dispatchesElsewhere(opId: string): boolean {
  const backendId = readOp(opId)?.canonical?.executionPlacement?.backendId;
  return !!backendId && backendId !== IN_PROCESS_EXECUTION_BACKEND_ID;
}

/** Hand the caller of op `opId` the tool side's events that come back from
 *  the process its tools run in. A run in this process gets nothing here: its
 *  dispatcher hands them over itself. Returns the unsubscribe. */
export function forwardRelayedToolEvents(
  opId: string,
  sessionId: string,
  onEvent: (event: ServerEvent) => void,
  elsewhere: (opId: string) => boolean = dispatchesElsewhere,
): () => void {
  return subscribeSessionEvents(sessionId, (event) => {
    if (!TOOL_SIDE_EVENTS.has(event.type)) return;
    const of = (event as { opId?: unknown }).opId;
    if (typeof of === "string" && of !== opId) return;
    if (elsewhere(opId)) onEvent(event);
  });
}

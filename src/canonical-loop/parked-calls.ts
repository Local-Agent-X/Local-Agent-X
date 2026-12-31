/**
 * The calls an op made that were held for the user's yes and never ran in it.
 *
 * A run with nobody to ask does not wait: the call is parked in the user's
 * inbox and the run goes on without it (tool-execution/deferred-call.ts), then
 * ends on its own. The state machine calls that `succeeded`, and every surface
 * showed "completed": a mail scan whose three requests were all held reported
 * itself done after 26 seconds (2026-12-31). resolveTerminalOpStatus
 * (checkpoint-stop.ts) reads this, so such an op is `partial` everywhere.
 *
 * Read from the structured `deferredTo` on the op's own tool rows, never from
 * a refusal's wording or the run's report. What the user answered later is the
 * inbox's to say: an approved call runs outside the op, which has ended.
 */
import { readOpMessages } from "./store.js";
import { isSeededHistoryRow } from "./public/message-ids.js";
import { opMessageRowToChatParam } from "./chat-runner/message-convert.js";
import { toolMessageBlock, toolMessageStatus, type CarriedToolMessage } from "../tool-execution/tool-message-carry.js";

/** The tools of the op's parked calls, one entry per call. A call the op made
 *  again, word for word, and that then ran is not one. */
export function parkedCallsOf(opId: string): string[] {
  const called = new Map<string, { tool: string; key: string }>();
  const parked = new Map<string, { tool: string; key: string }>();
  for (const row of readOpMessages(opId)) {
    if (isSeededHistoryRow(row.messageId)) continue;
    const message = opMessageRowToChatParam(row);
    if (message?.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        if (call.type === "function") called.set(call.id, { tool: call.function.name, key: `${call.function.name}\n${call.function.arguments}` });
      }
    } else if (message?.role === "tool") {
      const call = called.get(message.tool_call_id);
      if (!call) continue;
      const carried = message as CarriedToolMessage;
      if (toolMessageBlock(carried)?.deferredTo) parked.set(message.tool_call_id, call);
      else if (toolMessageStatus(carried) === "ok") {
        for (const [id, earlier] of parked) if (earlier.key === call.key) parked.delete(id);
      }
    }
  }
  return [...parked.values()].map((call) => call.tool);
}

/** `http_request (3), email_send`. */
export function parkedCallsList(tools: readonly string[]): string {
  return [...new Set(tools)].map((tool) => {
    const n = tools.filter((other) => other === tool).length;
    return n > 1 ? `${tool} (${n})` : tool;
  }).join(", ");
}

/** The line a parent sees for an op that ended with parked calls. One line,
 *  opening with the PARTIAL marker as describeCheckpointStop's does. */
export function describeParkedCalls(opId: string, tools: readonly string[]): string {
  return `PARTIAL — child op ${opId} ended with calls that never ran in it: ${parkedCallsList(tools)}. Each was held for the user's approval and put in their inbox, so what depended on them is NOT done; an approved call runs on its own there, and this op does not go on. Tell the user what is waiting for their approval; do not submit the same calls again.`;
}

/** The same fact beside the report of an agent's or a scheduled job's run. */
export function parkedCallsNote(tools: readonly string[]): string {
  return tools.length === 0 ? "" : `[The run's record: these calls did not run and were put in the user's inbox for their approval: ${parkedCallsList(tools)}. What depended on them is not done unless the user has approved them since.]`;
}

/**
 * The model's view of a conversation, with what it searched for on its
 * provider's own servers stated after the step that searched
 * (providers/provider-search-history.ts says why the model has to be told).
 *
 * Added to the view and never stored: the searches are on the assistant row
 * already, so chats saved before this was sent are covered too. In the view,
 * ahead of every provider's converter, so a provider cannot be missed.
 *
 * Always after the step, past the results of the calls it made: a provider
 * takes nothing between a call and its result, and a row put in front of a
 * step's reasoning makes Claude drop that reasoning (digest-row.ts). The place
 * is the same on every later request, so requests still only grow at the end.
 *
 * A row of the app's, not words in the model's own message: text put there is
 * copied into its next reply, and read aloud on a call.
 */
import type { CanonicalMessage } from "../contract-types.js";
import { searchList, searchRecord } from "../../providers/provider-search-history.js";

function recordAfter(step: CanonicalMessage): CanonicalMessage | null {
  const content = step.content as { webSearches?: unknown } | null | undefined;
  const text = searchRecord(searchList(content?.webSearches));
  // The step's own id leads, so a row replayed from the chat still reads as one (public/message-ids.ts).
  return text ? { ...step, messageId: `${step.messageId}-searches`, role: "user", content: { text, kind: "search" } } : null;
}

export function withSearchRecords(messages: readonly CanonicalMessage[]): CanonicalMessage[] {
  const out: CanonicalMessage[] = [];
  let record: CanonicalMessage | null = null;
  for (const m of messages) {
    if (record && m.role !== "tool_result") { out.push(record); record = null; }
    out.push(m);
    if (m.role === "assistant") record = recordAfter(m);
  }
  if (record) out.push(record);
  return out;
}

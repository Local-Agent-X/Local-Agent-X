import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { stripEphemeralMessages } from "../../providers/sanitize.js";

/**
 * Add one turn's rows to the stored conversation. A turn only ever ADDS: the
 * transcript file is rewritten from `session.messages` on every save
 * (memory/session-message-log.ts writeSessionLog), so a writer that set it to
 * the run's own view of the history (the compaction checkpoint plus the recent
 * tail) erased every older message from disk. The delegation ack turn did
 * that (2026-11-01); the chat turn appended. Both go through here now.
 *
 * A stored system row is part of the conversation and stays: it is what the
 * chat opens on (an /api/compact summary from before 2026-12-29, the summary a continued chat starts
 * from, a handoff brief) and the model's only copy of what came before. A turn
 * never adds one: a run's own system prompt is not conversation. Of the rest,
 * tool rows and any row with text, tool calls or images are kept.
 */
export function appendTurnToSession(
  session: { messages: ChatCompletionMessageParam[] },
  turnRows: ChatCompletionMessageParam[],
): void {
  const added = turnRows.filter((m) => m.role !== "system");
  session.messages = stripEphemeralMessages([...session.messages, ...added]).filter((m) => {
    if (m.role === "tool") return true;
    return Boolean(m.content || (m as { tool_calls?: unknown }).tool_calls || (m as { images?: unknown[] }).images?.length);
  });
}

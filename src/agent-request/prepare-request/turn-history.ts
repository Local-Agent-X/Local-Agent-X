/**
 * The conversation this turn sends: sanitized, then the session's compaction
 * checkpoint applied (context-manager/checkpoint-history.ts).
 *
 * The checkpoint is sized against the model's window, so a local model's
 * window is settled first (local-runtimes/window-settle.ts): on a model's
 * first use the window is otherwise the 8,192 floor until the chat request
 * goes out, and the checkpoint was cut against that. A window still unsettled
 * after the bounded wait bounds this request but is never saved.
 *
 * Cloud providers need no settle: their windows come from the pinned table in
 * context-manager/model-windows.ts, fixed for the process, so their
 * provenance is never a local guess and their checkpoints persist as before.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { AgentRequestInput } from "../types.js";
import type { CheckpointedHistory, CheckpointSizing } from "../../context-manager/checkpoint-history.js";
import { checkpointedHistory, rowsSinceCheckpoint, standingHistory } from "../../context-manager/checkpoint-history.js";
import { effectiveContextWindow } from "../../context-manager/effective-window.js";
import { resolveContextWindow } from "../../context-manager/model-windows.js";
import { cutOpeningRow, DEFAULT_CARRY_CHARS, leadingSystemRows } from "../../context-manager/opening-rows.js";
import { lastWholeRows } from "../../context-manager/whole-calls.js";
import { sanitizeHistory } from "../../providers/sanitize.js";
import { settleLocalModelWindow } from "../../local-runtimes/window-settle.js";

/** The window a conversation on this model is sized against, once a local
 *  model's is settled, and what its requests carry besides it. */
export async function conversationSizing(
  sessionId: string | undefined,
  resolved: { provider: string; model: string },
): Promise<CheckpointSizing & { windowTokens: number }> {
  if (resolved.provider === "local") await settleLocalModelWindow(resolved.model);
  const { provenance } = resolveContextWindow(resolved.model);
  // The system prompt and tools this session's requests were measured to
  // carry (Anthropic sessions; none measured yet → 0). Imported on use: the
  // module pulls in the turn loop.
  const { getSessionBaselineTokens } = await import("../../canonical-loop/index.js");
  return {
    windowTokens: effectiveContextWindow(resolved.model),
    windowIsGuess: provenance === "floor" || provenance === "declared",
    overheadTokens: getSessionBaselineTokens(sessionId, resolved.model) ?? 0,
  };
}

export async function turnHistory(
  input: Pick<AgentRequestInput, "sessionMessages" | "maxHistory" | "compactionCheckpoint"> & { sessionId?: string },
  resolved: { provider: string; model: string },
): Promise<CheckpointedHistory> {
  const sanitized = sanitizeHistory(input.sessionMessages);
  // Explicit caller cap (a messaging channel, an app's chat, a peer): no window
  // involved. What a checkpoint says of the older rows opens the view, as an
  // opening row does.
  if (input.maxHistory) return { messages: lastRows(rowsSinceCheckpoint(sanitized, input.compactionCheckpoint), input.maxHistory) };
  const { windowTokens, ...sizing } = await conversationSizing(input.sessionId, resolved);
  return checkpointedHistory(sanitized, { compactionCheckpoint: input.compactionCheckpoint }, windowTokens, { ...sizing, sessionId: input.sessionId });
}

/**
 * The conversation a chat's next message will replay, worked out before the
 * message comes; null when that message will fold the chat under a new
 * summary first, which this never writes.
 */
export async function nextTurnHistory(
  input: Pick<AgentRequestInput, "sessionMessages" | "compactionCheckpoint"> & { sessionId?: string },
  resolved: { provider: string; model: string },
): Promise<ChatCompletionMessageParam[] | null> {
  const { windowTokens, ...sizing } = await conversationSizing(input.sessionId, resolved);
  return standingHistory(sanitizeHistory(input.sessionMessages), { compactionCheckpoint: input.compactionCheckpoint }, windowTokens, sizing);
}

/** The last `max` rows (and the call their first results answer), behind the system rows the chat opens on: those are the
 *  only copy of what came before, so they are outside the count, and share what
 *  a carried opening row may take. */
function lastRows(messages: ChatCompletionMessageParam[], max: number): ChatCompletionMessageParam[] {
  const lead = leadingSystemRows(messages);
  const opening = messages.slice(0, lead).map((m) =>
    m.role === "system" && typeof m.content === "string" ? { ...m, content: cutOpeningRow(m.content, Math.floor(DEFAULT_CARRY_CHARS / lead)) } : m);
  return [...opening, ...lastWholeRows(messages.slice(lead), max)];
}

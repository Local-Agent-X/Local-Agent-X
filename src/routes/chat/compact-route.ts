import type { IncomingMessage, ServerResponse } from "node:http";

import { summarizeOldMessages } from "../../context-manager/compaction.js";
import { MANUAL_COMPACT_KEEP_RECENT } from "../../context-manager/compaction-policy.js";
import { briefToSave, earlierSummaryText, isNothingNotable, splitOpeningBriefs } from "../../context-manager/opening-rows.js";
import { markedMessage, senderOf } from "../../memory/message-sender.js";
import { messageProvenance } from "../../memory/session-message-provenance.js";
import { CompactSchema, validateBody } from "../../route-schemas.js";
import type { ServerContext } from "../../server-context.js";
import type { Session } from "../../types.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { broadcastAll } from "../../chat-ws/broadcast.js";
import { forgetSessionContextReading } from "../../canonical-loop/public/context-reading.js";
import { COMPACT_TURN_RUNNING, compactRefusal } from "../../session/compact-refusal.js";
import { holdTurnsDuring } from "../../session/compaction-hold.js";
import { hasActiveTurn } from "../../session/turn-lock.js";

/**
 * Handle POST /api/compact. Builds a summary of older messages and persists
 * it as a leading `system` row in `session.messages` (round-tripped through
 * a `summary` row in the per-session jsonl on disk). prepareAgentRequest
 * then sees the system message at index 0 and uses it without any
 * special-case slice/prepend logic.
 *
 * Returns `true` if the request was handled.
 */
export async function handleCompactRoute(
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ServerContext,
): Promise<boolean> {
  if (!(method === "POST" && url.pathname === "/api/compact")) return false;

  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const raw = await safeParseBody(req);
  const parsed = validateBody(raw, CompactSchema);
  if (!parsed.success) { json(400, { error: parsed.error }); return true; }

  const sessionId = parsed.data.sessionId!;
  // Read-modify-write of the transcript: flush any in-flight bridge write
  // first, or we'd compact (and persist) a transcript missing the last turn.
  await ctx.flushSession(sessionId);
  const refusal = compactRefusal(sessionId, ctx.getOrCreateSession(sessionId).messages.length);
  if (refusal) { json(200, { ok: false, reason: refusal }); return true; }
  json(200, await holdTurnsDuring(sessionId, () => compactSession(ctx, sessionId)));
  return true;
}

const TRANSCRIPT_CHANGED = "This chat changed while it was being compacted, so nothing was compacted. Press Compact again.";

/** Whether `now` is still the transcript `copied` was taken from. The same
 *  objects, or, when the chat was read back from disk, the same messages. */
function sameTranscript(copied: Session["messages"], now: Session["messages"]): boolean {
  return copied.length === now.length && copied.every((m, i) => m === now[i]
    || (messageProvenance(m)?.id === messageProvenance(now[i])?.id && JSON.stringify(m) === JSON.stringify(now[i])));
}

/** Summarize the older part of the transcript and save the shortened one.
 *  Runs inside the compaction hold, so no new turn reads the transcript
 *  until it returns. */
async function compactSession(ctx: ServerContext, sessionId: string): Promise<Record<string, unknown>> {
  const copied = [...ctx.getOrCreateSession(sessionId).messages];
  const KEEP_RECENT = Math.min(MANUAL_COMPACT_KEEP_RECENT, copied.length - 5);
  let cutIdx = Math.max(0, copied.length - KEEP_RECENT);
  for (let i = cutIdx; i < copied.length; i++) {
    if (copied[i].role === "user") { cutIdx = i; break; }
  }
  // A handoff brief keeps its own row beside the summary.
  const { briefs, rest: oldMessages } = splitOpeningBriefs(copied.slice(0, cutIdx));
  const recentMessages = copied.slice(cutIdx);

  // Prefer the canonical LLM summary — the same path the automatic per-turn
  // compaction uses — so the button produces a real digest, not a flat quote
  // dump. Fall back to a transcript digest when the LLM call is disabled,
  // times out, or fails, so the button never errors.
  let summaryBody = await summarizeOldMessages(oldMessages, { sessionId });
  if (!summaryBody) {
    const lines: string[] = [];
    for (const m of oldMessages) {
      if (m.role === "system" && typeof m.content === "string") {
        // An earlier summary is the only copy of what it says: kept whole.
        const said = earlierSummaryText(m.content);
        if (!isNothingNotable(said)) lines.push(said);
      } else if (m.role === "user" && typeof m.content === "string") {
        const sender = senderOf(m, m.content);
        const cut = (words: string): string => words.slice(0, 200).replace(/\n/g, " ");
        lines.push(sender ? markedMessage(m.content, sender, cut) : `[User] ${cut(m.content)}`);
      } else if (m.role === "assistant" && typeof m.content === "string") {
        lines.push(`[Agent] ${m.content.split("\n").filter(l => l.trim()).slice(0, 2).join(" ").slice(0, 200)}`);
      }
    }
    summaryBody = lines.join("\n");
  }
  // The summary takes seconds; a turn started meanwhile owns the transcript.
  await ctx.flushSession(sessionId);
  if (hasActiveTurn(sessionId)) return { ok: false, reason: COMPACT_TURN_RUNNING };
  // One that started and ended meanwhile left rows this copy does not have.
  const session = ctx.getOrCreateSession(sessionId);
  if (!sameTranscript(copied, session.messages)) return { ok: false, reason: TRANSCRIPT_CHANGED };
  const compactSummary =
    `[COMPACTED CONTEXT — ${oldMessages.length} messages summarized]\n${summaryBody}\n[END COMPACTED CONTEXT — ${recentMessages.length} recent messages follow]`;

  session.messages = [
    // First: the session log knows a compacted chat by its first row.
    { role: "system", content: compactSummary },
    ...briefs.map(briefToSave),
    ...recentMessages,
  ];
  // It counts rows of the transcript just replaced.
  delete session.compactionCheckpoint;
  session.updatedAt = Date.now();
  ctx.sessionStore.save(session);
  // It measured the conversation just replaced.
  forgetSessionContextReading(sessionId);

  const counts = { compactedAt: oldMessages.length, oldCount: oldMessages.length, recentCount: recentMessages.length };
  // A tab open on this chat did not ask for this when the phone or another tab
  // did: its gauge would go on showing the size from before.
  broadcastAll({ type: "chat_compacted", sessionId, ...counts });
  return { ok: true, ...counts };
}


import type { IncomingMessage, ServerResponse } from "node:http";

import { summariesMakeWay } from "../../agent-request/prepare-request/summary-while-idle.js";
import { checkpointByHand } from "../../context-manager/checkpoint-history.js";
import { sanitizeHistory } from "../../providers/sanitize.js";
import { messageProvenance } from "../../memory/session-message-provenance.js";
import { CompactSchema, validateBody } from "../../route-schemas.js";
import type { ServerContext } from "../../server-context.js";
import type { Session } from "../../types.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { broadcastAll } from "../../chat-ws/broadcast.js";
import { forgetSessionContextReading } from "../../canonical-loop/public/context-reading.js";
import { COMPACT_TURN_RUNNING, compactRefusal, nothingOlder } from "../../session/compact-refusal.js";
import { holdTurnsDuring } from "../../session/compaction-hold.js";
import { hasActiveTurn } from "../../session/turn-lock.js";

/**
 * Handle POST /api/compact. Cuts the chat's checkpoint now: from the next
 * message on, the model is sent a summary in place of the older messages
 * (context-manager/checkpoint-history.ts), as when the harness compacts. Every
 * message stays in the chat; nothing here writes `session.messages`.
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
  // Flush any in-flight bridge write first, or we'd summarize (and save) a
  // chat missing the last turn.
  await ctx.flushSession(sessionId);
  const refusal = compactRefusal(sessionId, ctx.getOrCreateSession(sessionId));
  if (refusal) { json(200, { ok: false, reason: refusal }); return true; }
  summariesMakeWay(); // the user waits for this one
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

/** Summarize the older messages and save the summary as the chat's checkpoint.
 *  Runs inside the compaction hold, so no new turn reads the chat until it
 *  returns. */
async function compactSession(ctx: ServerContext, sessionId: string): Promise<Record<string, unknown>> {
  const { messages, compactionCheckpoint } = ctx.getOrCreateSession(sessionId);
  const copied = [...messages];
  // The rows a request is made of, which is what a checkpoint counts.
  const sent = sanitizeHistory(copied);
  const checkpoint = await checkpointByHand(sent, compactionCheckpoint, sessionId);
  if (!checkpoint) return { ok: false, reason: nothingOlder(compactionCheckpoint) };
  // The summary takes seconds; a turn started meanwhile owns the chat.
  await ctx.flushSession(sessionId);
  if (hasActiveTurn(sessionId)) return { ok: false, reason: COMPACT_TURN_RUNNING };
  // One that started and ended meanwhile left rows this copy does not have.
  const session = ctx.getOrCreateSession(sessionId);
  if (!sameTranscript(copied, session.messages)) return { ok: false, reason: TRANSCRIPT_CHANGED };
  session.compactionCheckpoint = checkpoint;
  session.updatedAt = Date.now();
  ctx.sessionStore.save(session);
  // It measured a request that carried the older messages.
  forgetSessionContextReading(sessionId);

  const oldCount = checkpoint.coversThrough;
  const counts = { compactedAt: oldCount, oldCount, recentCount: sent.length - oldCount };
  // A tab open on this chat did not ask for this when the phone or another tab
  // did: its gauge would go on showing the size from before.
  broadcastAll({ type: "chat_compacted", sessionId, ...counts });
  return { ok: true, ...counts };
}

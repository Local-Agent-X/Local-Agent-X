import type { IncomingMessage, ServerResponse } from "node:http";

import { summarizeOldMessages } from "../../context-manager/compaction.js";
import { MANUAL_COMPACT_KEEP_RECENT } from "../../context-manager/compaction-policy.js";
import { CompactSchema, validateBody } from "../../route-schemas.js";
import type { ServerContext } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { hasActiveTurn } from "../../session/turn-lock.js";
import { holdTurnsDuring, isCompactionHeld } from "../../session/compaction-hold.js";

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
  // Compacting rewrites the transcript; a running turn writes it too, and
  // whichever saved last would drop the other's messages.
  if (hasActiveTurn(sessionId)) { json(200, { ok: false, reason: TURN_RUNNING }); return true; }
  if (isCompactionHeld(sessionId)) { json(200, { ok: false, reason: "Already compacting this chat." }); return true; }
  json(200, await holdTurnsDuring(sessionId, () => compactSession(ctx, sessionId)));
  return true;
}

const TURN_RUNNING = "A turn is running. Compact when it finishes.";

/** Summarize the older part of the transcript and save the shortened one.
 *  Runs inside the compaction hold, so no new turn reads the transcript
 *  until it returns. */
async function compactSession(ctx: ServerContext, sessionId: string): Promise<Record<string, unknown>> {
  const session = ctx.getOrCreateSession(sessionId);
  if (session.messages.length < 10) {
    return { ok: false, reason: `Only ${session.messages.length} messages (need 10+)` };
  }

  const KEEP_RECENT = Math.min(MANUAL_COMPACT_KEEP_RECENT, session.messages.length - 5);
  let cutIdx = Math.max(0, session.messages.length - KEEP_RECENT);
  for (let i = cutIdx; i < session.messages.length; i++) {
    if (session.messages[i].role === "user") { cutIdx = i; break; }
  }
  const oldMessages = session.messages.slice(0, cutIdx);
  const recentMessages = session.messages.slice(cutIdx);

  // Prefer the canonical LLM summary — the same path the automatic per-turn
  // compaction uses — so the button produces a real digest, not a flat quote
  // dump. Fall back to a transcript digest when the LLM call is disabled,
  // times out, or fails, so the button never errors.
  let summaryBody = await summarizeOldMessages(oldMessages, { sessionId });
  if (!summaryBody) {
    const lines: string[] = [];
    for (const m of oldMessages) {
      if (m.role === "user" && typeof m.content === "string") {
        lines.push(`[User] ${m.content.slice(0, 200).replace(/\n/g, " ")}`);
      } else if (m.role === "assistant" && typeof m.content === "string") {
        lines.push(`[Agent] ${m.content.split("\n").filter(l => l.trim()).slice(0, 2).join(" ").slice(0, 200)}`);
      }
    }
    summaryBody = lines.join("\n");
  }
  // The summary takes seconds; a turn started meanwhile owns the transcript.
  if (hasActiveTurn(sessionId)) return { ok: false, reason: TURN_RUNNING };
  const compactSummary =
    `[COMPACTED CONTEXT — ${oldMessages.length} messages summarized]\n${summaryBody}\n[END COMPACTED CONTEXT — ${recentMessages.length} recent messages follow]`;

  session.messages = [
    { role: "system", content: compactSummary },
    ...recentMessages,
  ];
  session.updatedAt = Date.now();
  ctx.sessionStore.save(session);

  return {
    ok: true,
    compactedAt: oldMessages.length,
    oldCount: oldMessages.length,
    recentCount: recentMessages.length,
  };
}


import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import { broadcastAll } from "../../chat-ws/broadcast.js";
import { CLIENT_MESSAGE_ID_PATTERN } from "../../broker-transport/vendor/message-ids.js";
import { forgetSessionContextReading } from "../../canonical-loop/public/context-reading.js";
import { checkpointStillCovering } from "../../context-manager/checkpoint-history.js";
import { retractLastTurn, type RetractRefusal } from "../../memory/retract-last-turn.js";
import { validateBody } from "../../route-schemas.js";
import type { ServerContext } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { hasActiveTurn } from "../../session/turn-lock.js";

// "turn"     → drop the whole last user+assistant/tool turn (drop-last / edit-resend)
// "response" → keep the last user row, drop only its trailing answer (regenerate)
const RetractSchema = z.object({
	sessionId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional().default("default"),
	mode: z.enum(["turn", "response"]).optional().default("turn"),
	// The turn the user pressed on, by an id its user message was sent under.
	// Absent (the desktop's page, an older phone): whichever turn is last.
	turnMessageId: z.string().regex(CLIENT_MESSAGE_ID_PATTERN).optional(),
});

const REFUSAL_REASONS: Record<RetractRefusal, string> = {
	not_last_turn: "That message is no longer the last one in this chat, so nothing was taken back.",
	turn_not_found: "That message is not in this chat: it was already taken back, or it never arrived. Nothing was taken back.",
};

/**
 * Handle POST /api/retract. Hard-truncates the tail of `session.messages` —
 * the sessionId-keyed conversation history that seeds every new turn's model
 * context — so the last committed turn stops polluting context. Mirrors
 * POST /api/compact's read-modify-write skeleton.
 *
 * mode:"turn" removes the whole last turn INCLUSIVE of its user row (for
 * drop-last / edit-and-resend); mode:"response" keeps the user row and drops
 * only the trailing assistant/tool rows (for regenerate). The leading
 * compaction-summary row is the floor and is never removed.
 *
 * `turnMessageId` names the turn: a request held up on its way, or sent again
 * after its answer was lost, is refused (409 with a `code`) once another turn
 * is last or the named one is gone, where it used to take back a different turn.
 *
 * Returns `true` if the request was handled.
 */
export async function handleRetractRoute(
	method: string,
	url: URL,
	req: IncomingMessage,
	res: ServerResponse,
	ctx: ServerContext,
): Promise<boolean> {
	if (!(method === "POST" && url.pathname === "/api/retract")) return false;

	const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
	const raw = await safeParseBody(req);
	const parsed = validateBody(raw, RetractSchema);
	if (!parsed.success) { json(400, { error: parsed.error }); return true; }

	const sessionId = parsed.data.sessionId!;
	// Read-modify-write of the transcript: flush any in-flight bridge write
	// first, or we'd truncate a transcript missing the very turn being retracted.
	await ctx.flushSession(sessionId);

	// A live turn is still writing this transcript; retracting under it would
	// race the writer (last-writer-wins) and drop rows out from under it. The
	// caller must cancel the turn first, then retract.
	if (hasActiveTurn(sessionId)) {
		json(409, { ok: false, reason: "A turn is active for this session; cancel it before retracting." });
		return true;
	}

	const session = ctx.getOrCreateSession(sessionId);
	const includeUser = parsed.data.mode === "turn";
	const { messages, removed, refused } = retractLastTurn(session.messages, { includeUser, turnMessageId: parsed.data.turnMessageId });

	if (refused) {
		json(409, { ok: false, code: refused, reason: REFUSAL_REASONS[refused], removed: 0 });
		return true;
	}

	if (removed === 0) {
		json(200, { ok: false, reason: "Nothing to retract (no committed user turn above the compaction floor).", removed: 0 });
		return true;
	}

	session.messages = messages;
	session.compactionCheckpoint = checkpointStillCovering(messages, session.compactionCheckpoint);
	session.updatedAt = Date.now();
	ctx.sessionStore.save(session);
	forgetSessionContextReading(sessionId);

	// The compact route does NOT broadcast; retract SHOULD, so OTHER sockets
	// re-render from the server's now-authoritative history instead of showing
	// the turn we just dropped. Sent BARE via broadcastAll (not wrapped in a
	// {type:"event"} envelope) so the client's dispatchChatWsNonEvent handler
	// sees msg.type === "history_changed" — the same bare-control-frame path as
	// settings_changed / learning_changed. broadcastToSession would wrap it and
	// the client would silently drop it; the sessionId field scopes the rehydrate.
	broadcastAll({ type: "history_changed", sessionId });

	json(200, { ok: true, mode: parsed.data.mode, removed, messageCount: session.messages.length });
	return true;
}

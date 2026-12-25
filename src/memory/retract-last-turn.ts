import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

import { isHarnessRow } from "../harness-rows.js";
import { isCompactionSummaryText } from "../types.js";
import { messageIdsOf } from "../broker-transport/vendor/message-ids.js";
import { messageProvenance } from "./session-message-provenance.js";

export interface RetractOptions {
	/**
	 * true  → drop the whole last turn INCLUSIVE of its trailing `user` row
	 *         (drop-last / edit-and-resend): remove from the tail back through
	 *         and including that user message.
	 * false → keep the last `user` row, drop only the trailing
	 *         assistant/tool rows that answered it (regenerate).
	 */
	includeUser: boolean;
	/**
	 * The turn the caller means, by an id its user message was sent under
	 * (vendor/message-ids.ts). Anything else is then left alone: a request that
	 * arrives late must not take back the turn that happens to be last by then.
	 */
	turnMessageId?: string;
}

/** Why a named turn was not taken back: another turn is last, or no message in
 *  the chat has that id (taken back already, or never arrived). */
export type RetractRefusal = "not_last_turn" | "turn_not_found";

export interface RetractResult {
	messages: ChatCompletionMessageParam[];
	/** Count of rows removed from the tail. 0 means nothing changed. */
	removed: number;
	/** Only for a named turn; nothing was removed. */
	refused?: RetractRefusal;
}

/**
 * Pure, I/O-free truncation of `session.messages`. Finds the last `user` row
 * and removes the tail from there (the last committed turn) so it stops
 * seeding new-turn model context.
 *
 * COMPACTION FLOOR: a leading `{role:"system", content:"[COMPACTED CONTEXT — …]"}`
 * row (COMPACTION_PREFIX) is the immovable floor — it is never a `user` row so
 * the search never selects it, and the search range excludes index 0 when the
 * floor is present, so it can never be truncated away.
 *
 * VOICE-SAFE: operates purely on message ROLES, never on op type, so it treats
 * a voice_turn's committed rows exactly like a chat turn's.
 *
 * Returns the input unchanged (removed:0) when there is no `user` row to cut
 * back to (empty array, compaction-only, or a transcript with no user turn).
 *
 * The user row it cuts back to is the last one, which in a turn the user wrote
 * into while it ran is that later message; a named turn is matched to that row.
 */
export function retractLastTurn(
	messages: ChatCompletionMessageParam[],
	opts: RetractOptions,
): RetractResult {
	const first = messages[0];
	const hasCompactionFloor =
		first !== undefined &&
		first.role === "system" &&
		isCompactionSummaryText(first.content);
	// Rows at indices below `floor` are protected and never scanned/removed.
	const floor = hasCompactionFloor ? 1 : 0;

	let userIdx = -1;
	for (let i = messages.length - 1; i >= floor; i--) {
		// A trailing nudge is role:"user" but is not the user's turn — retracting
		// to it would cut the harness's instruction and leave the real message.
		if (messages[i].role === "user" && !isHarnessRow(messages[i])) { userIdx = i; break; }
	}
	if (opts.turnMessageId !== undefined) {
		const named = opts.turnMessageId;
		const isNamed = (m: ChatCompletionMessageParam) => messageIdsOf(messageProvenance(m)?.sentIds).includes(named);
		if (!messages.some(isNamed)) return { messages, removed: 0, refused: "turn_not_found" };
		if (userIdx === -1 || !isNamed(messages[userIdx])) return { messages, removed: 0, refused: "not_last_turn" };
	}
	if (userIdx === -1) return { messages, removed: 0 };

	// turn mode: cut the user row too; response mode: keep it, drop what follows.
	const cut = opts.includeUser ? userIdx : userIdx + 1;
	const removed = messages.length - cut;
	if (removed <= 0) return { messages, removed: 0 };

	return { messages: messages.slice(0, cut), removed };
}

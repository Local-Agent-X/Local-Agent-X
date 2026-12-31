// Compaction & truncation POLICY — the single authority for "when do we
// compact and how much survives". Every budget, threshold, and keep count that
// decides those questions lives in context-manager:
//
//   token-estimation.ts  chars→tokens ratio + message/anchored counting
//   model-windows.ts     nominal window table + provider fallbacks
//   effective-window.ts  transport-aware window clamp (CLI/OAuth ≈ 200k)
//   status.ts            fullness → warn/compact/critical verdict
//   compaction.ts        the one LLM summarizer (prompt + call)
//   THIS FILE            the per-lane trigger bands, keep counts, and digest
//                        budgets those verdicts and the lanes act on
//
// POLICY vs LANE MECHANICS — what deliberately stays at the call sites:
//   canonical-loop/turn-loop/compact-history.ts  CanonicalMessage→chat
//     projection, tool-pairing-safe split, usage-anchor mapping, the
//     summarize circuit breaker, and how the summary row is folded in.
//   providers/sanitize.ts  provider-shape sanitizing, the user-boundary cut
//     walk, digest line rendering, and the background summary cache.
// Those decide HOW a lane reshapes its view, never WHEN or HOW MUCH — if a
// number here changes, both lanes move together.
//
// WHEN to compact is two user settings, read by every lane on every provider:
// "Compact at" in tokens (compactAtTokens, default 400K) and in percent of the
// window (compactAtPercent, default 90), whichever a window reaches first. On
// a 1M window the token line binds; on a small local window the percentage
// does. The token line exists because a chat that ran to ~1M prompt tokens a
// call cost dollars a message and answered worse (compact-at-range.ts). Of
// the percentage alone: providers serve the whole measured window, and a
// regex-scored recall test held at every size tried. Measured 2026-10-26 on the owner's two
// day-to-day models (a long coding transcript with an early constraint, a
// buried fact, a revised decision; scored by regex, two runs per size):
// gpt-6-sol and claude-opus-5-5 answered correctly at ~145K, 290K, 435K,
// 578K, 720K and 860K input tokens. The old Codex lane compacted at 35% on
// the strength of one 334K run in April that lost its task, on an older model
// in a harness with many since-fixed bugs; it did not reproduce.
//
// The keep units still differ by lane on purpose:
//   - the turn loop keeps a token-pressure-tiered COUNT of rows (6/4/2),
//     widened in the default band to a token budget (TURN_TAIL_WINDOW_SHARE),
//     because it resizes per turn against the model window; before any of
//     that it stubs older rounds' tool output (PRUNE_KEEP_TOOL_ROUNDS);
//   - the between-messages checkpoint keeps a least row count, widened to the
//     same token budget (keptTailTokens).

import { getSetting } from "../settings.js";
import { COMPACT_AT_RANGE, COMPACT_AT_TOKENS_RANGE, DEFAULT_COMPACT_AT, DEFAULT_COMPACT_AT_TOKENS } from "./compact-at-range.js";

// ─── Trigger bands (consumed by status.ts) ──────────────────────────────────

export interface CompactionTriggers {
	/** UI warning — nothing fires yet. */
	warningAt: number;
	/** shouldCompact: summarize at the next opportunity. */
	compactAt: number;
	/** forceCompact: critical, compact now. */
	criticalAt: number;
}

export { DEFAULT_COMPACT_AT, COMPACT_AT_RANGE, DEFAULT_COMPACT_AT_TOKENS, COMPACT_AT_TOKENS_RANGE };

/** The user's "Compact at", in percent of the model's measured window. */
export function compactAtPercent(): number {
	const v = getSetting<number>("compactAtPercent");
	return typeof v === "number" && Number.isFinite(v) && v >= COMPACT_AT_RANGE.min && v <= COMPACT_AT_RANGE.max
		? Math.round(v)
		: DEFAULT_COMPACT_AT;
}

/** The user's "Compact at" in tokens; 0 = off (the percentage alone). */
export function compactAtTokens(): number {
	const v = getSetting<number>("compactAtTokens");
	if (v === 0) return 0;
	return typeof v === "number" && Number.isFinite(v) && v >= COMPACT_AT_TOKENS_RANGE.min && v <= COMPACT_AT_TOKENS_RANGE.max
		? Math.round(v)
		: DEFAULT_COMPACT_AT_TOKENS;
}

/** "Compact at" for a window of `windowTokens`, in percent of it: the token
 *  line's share of the window when that comes first, the percentage otherwise. */
export function compactAtPercentFor(windowTokens: number): number {
	const percent = compactAtPercent();
	const tokens = compactAtTokens();
	if (!tokens || !(windowTokens > 0)) return percent;
	return Math.min(percent, Math.max(1, Math.floor((tokens * 100) / windowTokens)));
}

/** The bands for a window. Under the percentage the UI warns 15 points
 *  before "Compact at", and compaction is forced 5 points after (never past
 *  97). Under the token line the warning (where the conversation is folded
 *  between messages) sits at three quarters of it: 300K of a 400K line, so a
 *  turn starts with 100K of room. 15 points of a 1M window would fold at
 *  250K. Without a window, the percentage's bands. */
export function compactionTriggers(windowTokens = 0): CompactionTriggers {
	const percent = compactAtPercent();
	const compactAt = compactAtPercentFor(windowTokens);
	const warningAt = compactAt < percent ? Math.floor((compactAt * 3) / 4) : compactAt - 15;
	return { warningAt, compactAt, criticalAt: Math.min(97, compactAt + 5) };
}

/** How far toward a fold line a conversation is when its summary is started
 *  ahead of it (prepared-summary.ts). The line itself does not move: this only
 *  gives the summarizer the last 15% of the way to finish in. */
const PREPARE_AT_SHARE_OF_LINE = 0.85;

/** The sizes, in tokens, at which the next summary is written ahead, for a
 *  window: `midTask` under "Compact at", `betweenMessages` under the line the
 *  conversation is folded at between messages. 340K and 255K on a 1M window;
 *  on a small one the percentage binds, as it does for the lines. */
export function prepareSummaryAtTokens(windowTokens: number): { midTask: number; betweenMessages: number } {
	const { warningAt, compactAt } = compactionTriggers(windowTokens);
	const under = (percent: number) => Math.floor((windowTokens * percent * PREPARE_AT_SHARE_OF_LINE) / 100);
	return { midTask: under(compactAt), betweenMessages: under(warningAt) };
}

// ─── Turn-loop keep tiers (consumed by turn-loop/compact-history.ts) ────────

/**
 * The least trailing rows the turn loop keeps verbatim when it compacts,
 * tightening as fullness climbs; what fits beyond them is turnTailBudgetTokens'
 * to say. `forced` = the provider already rejected the call as over-window.
 */
export const TURN_KEEP_TIERS = {
	default: 6,
	tight: 4, // at ≥ tightAtPct
	aggressive: 2, // when forced, or at ≥ aggressiveAtPct
	tightAtPct: 95,
	aggressiveAtPct: 99,
} as const;

/**
 * After a summary the model keeps as many recent rows verbatim as fit in this
 * share of the window: never fewer than the lane's row count, and never more
 * than half the conversation's own tokens, so a summary always frees at least
 * half of it even when the system prompt is the bulk of the window. Six rows is
 * three tool calls of working memory; a fifth of a measured window is the recent
 * stretch a coding agent keeps referring back to.
 */
export const TURN_TAIL_WINDOW_SHARE = 0.2;

export function keptTailTokens(windowTokens: number, conversationTokens: number): number {
	return Math.max(0, Math.floor(Math.min(windowTokens * TURN_TAIL_WINDOW_SHARE, conversationTokens / 2)));
}

/** The share of the request budget a view that had to shrink is brought to:
 *  under every compaction line, so the next steps have room. */
export const FITTED_SHARE = 0.7;

export interface TurnTailSizing {
	/** How full the window is now. */
	percentage: number;
	/** The tokens a request may use. */
	windowTokens: number;
	/** The conversation and the rest of the request, as estimated. */
	conversationTokens: number;
	baselineTokens: number;
	/** The longest summary that will stand in front of the tail. */
	summaryTokens: number;
	/** Real tokens for each estimated one (at least 1): a refusal, or the
	 *  provider's own count, shows how low the estimate reads this history. */
	undercount: number;
	/** The provider refused the request: "once", or "again" after a retry this
	 *  budget already shaped. "refresh": a pass asked for only to have a fresh,
	 *  small view. */
	forced?: "once" | "again" | "refresh";
}

/**
 * The turn loop's tail, in estimated tokens. Past the tight line, or once
 * refused, it is also held to the room the request really has, with the
 * estimate corrected by what is known of its error. It used to be 0 there, and
 * being over the line says nothing about how much fits under it: a chat of 181K
 * tokens moved to a model with room for 180K came out as one summary and no
 * recent step, 140K of the window empty (2026-12-31). A second refusal in a row
 * proves this sizing wrong, so then only the keep tier's rows stay.
 */
export function turnTailBudgetTokens(t: TurnTailSizing): number {
	if (t.forced === "again" || t.forced === "refresh") return 0;
	if (!t.forced && t.percentage < TURN_KEEP_TIERS.tightAtPct) return keptTailTokens(t.windowTokens, t.conversationTokens);
	const window = t.windowTokens / Math.max(1, t.undercount);
	const room = window * FITTED_SHARE - t.baselineTokens - t.summaryTokens;
	return Math.max(0, Math.floor(Math.min(keptTailTokens(window, t.conversationTokens), room)));
}

export function turnCompactionKeepLast(percentage: number, forced: boolean): number {
	let keepLast: number = TURN_KEEP_TIERS.default;
	if (percentage >= TURN_KEEP_TIERS.tightAtPct) keepLast = TURN_KEEP_TIERS.tight;
	if (forced || percentage >= TURN_KEEP_TIERS.aggressiveAtPct) keepLast = TURN_KEEP_TIERS.aggressive;
	return keepLast;
}

// ─── Chat-lane keep counts (consumed by providers/sanitize.ts) ──────────────

// ─── Between-messages checkpoint (context-manager/checkpoint-history.ts) ────
//
// The successor to chatHistoryWindow above. That window bounds history by ROW
// COUNT and re-cuts on a schedule; these bound it by TOKENS and cut once,
// persisting the result, so the old part of a conversation is byte-identical
// from one message to the next.

/** Share of the model's window the CONVERSATION may occupy before the old part
 *  is checkpointed: the warning line, 15 points under "Compact at". This runs
 *  BETWEEN messages, so a turn that starts here has a full band of room to
 *  work before the in-turn compaction at "Compact at" fires. */
export function conversationBudgetShare(windowTokens = 0): number {
	return compactionTriggers(windowTokens).warningAt / 100;
}

/** The least messages kept verbatim after a checkpoint, so the model still sees
 *  the immediate exchange rather than a summary of it. keptTailTokens keeps more
 *  where they fit: after a long tool run eight messages are four calls. */
export const CHECKPOINT_KEEP_RECENT = 8;

/** Re-cut only once the verbatim tail has grown this much past the last
 *  checkpoint: without it the boundary advances every message and the
 *  prefix churns again. */
export const CHECKPOINT_REFRESH_MIN_GROWTH = 12;

// ─── Finished-turn tool results (context-manager/prune-tool-results.ts) ─────

/** A tool result from a turn before the last one is stubbed in the model's
 *  view unless it is this short: an error line or a one-word answer carries
 *  more than its stub would, and costs nothing to keep. */
export const PRUNED_RESULT_KEEP_CHARS = 200;

/**
 * The conversation size, in estimated tokens, past which finished turns' tool
 * output is stubbed whatever the window. A share of the window alone never
 * fired on the windows models now have: at 45% of 949k a chat carries ~425k
 * tokens of old dumps before anything is cleared. Measured on
 * op_chat_turn_1216a539bfeb405b (claude-opus-5-5, 2026-12-11): a one-line
 * question sent ~174k prompt tokens on each of 13 steps, ~124k of them history
 * and about 40% of that history test logs, git output and file reads from
 * earlier turns. Every step re-sends them, on every provider: at a cache read's
 * price where there is one, at full input price or a local prefill where there
 * is not, and as model time on each step either way.
 *
 * Twice PRUNE_BATCH_MIN_RECLAIM_TOKENS: a conversation this size has dumps
 * worth clearing. The newest finished turn is never stubbed (its "now edit what
 * you just read" is the re-read the window-share line was protecting), so this
 * costs a re-read only of output two or more messages old.
 */
export const FINISHED_TURN_PRUNE_AT_TOKENS = 32_768;

/** The conversation size past which finished turns' tool output is stubbed:
 *  the fixed line above, or toolRoundPruneAtPercent of a smaller window. */
export function finishedTurnPruneAtTokens(windowTokens: number): number {
	return Math.min(FINISHED_TURN_PRUNE_AT_TOKENS, Math.floor(windowTokens * (toolRoundPruneAtPercent(windowTokens) / 100)));
}

// ─── Tool rounds inside one op (canonical-loop/turn-loop/prune-tool-rounds.ts) ─

/**
 * Inside one long op — a code task, an agent job — every tool call answers the
 * same user message, so the finished-turn prune above never fires and the raw
 * output of dozens of rounds stays in view until the summary at "Compact at".
 * Output older than the newest PRUNE_KEEP_TOOL_ROUNDS rounds is stubbed instead,
 * in batches (pruneBatchPays below says when one is taken), so the view before
 * the old boundary stays byte-identical between batches. A result no longer
 * than PRUNE_MIN_RESULT_CHARS is kept; it costs less than it says.
 */
export const PRUNE_KEEP_TOOL_ROUNDS = 6;
export const PRUNE_BATCH_MIN_RECLAIM_TOKENS = 16_384;
export const PRUNE_MIN_RESULT_CHARS = 1_500;

/**
 * The least share of the conversation in view a prune batch must take out.
 *
 * A batch changes rows in the middle of the view, and a prefix cache (a
 * provider's, or a local runtime's KV cache) holds only up to the first changed
 * byte: everything the batch leaves behind is read again, at a cache write's
 * price where writes are priced. At a half, a batch takes out at least as much
 * as it leaves to be read again, so batching never costs more re-reading than
 * the conversation's own growth between two batches. The token floor alone let
 * a loop that reads a few large files a round take a batch EVERY round: each
 * round pushed one old round's ~40k tokens past the kept rounds, which cleared
 * 16k, and each batch rewrote the ~300k it kept (2026-12-24: 393k, 351k, 310k,
 * 260k tokens written on four rounds running). A view that cannot be halved by
 * stubbing is left for the summary at "Compact at".
 */
export const PRUNE_BATCH_MIN_VIEW_SHARE = 0.5;

/** Whether stubbing `reclaimTokens` out of a view of `viewTokens` is worth
 *  the re-read it causes: past the floor, and at least the share above. */
export function pruneBatchPays(reclaimTokens: number, viewTokens: number): boolean {
  return reclaimTokens >= Math.max(PRUNE_BATCH_MIN_RECLAIM_TOKENS, viewTokens * PRUNE_BATCH_MIN_VIEW_SHARE);
}

/**
 * How full the window must be, in percent, before a new prune batch is taken:
 * halfway to "Compact at". Below it the model keeps every result it gathered.
 * A stub made at a small fraction of a large window bought nothing and cost
 * the work back: on a 949k window an op stubbed at ~15% full, re-read the same
 * three source files and its 56 KB spec, and rewrote ~94k tokens of cache over
 * three batches (glasses build, 2026-11-27). On a small local window the batch
 * floor above already held pruning past about half full, so this line moves
 * nothing there.
 */
export function toolRoundPruneAtPercent(windowTokens = 0): number {
	return Math.floor(compactAtPercentFor(windowTokens) / 2);
}

// ─── Manual compaction keep count (consumed by checkpoint-history.ts) ───────

/**
 * Rows sent verbatim after the manual "Compact" button (POST /api/compact). Unlike
 * the turn loop (token-pressure-tiered) and the chat lane (per-channel), the
 * button runs on explicit user demand, not at a fullness threshold, so it keeps
 * a single flat count — smaller than the auto-truncate counts because the user
 * is deliberately reclaiming context right now. manualCut
 * snaps the cut forward to the next user message, so this is the most rows kept,
 * and clamps it against the session length.
 */
export const MANUAL_COMPACT_KEEP_RECENT = 20;


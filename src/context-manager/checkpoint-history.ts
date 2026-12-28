/**
 * What the model is sent as "the conversation so far".
 *
 * This replaces the row-count window (providers/truncate-history.ts): keep the
 * last N rows, slide by a step every message. Two costs made that the wrong
 * shape. It cut by COUNT, so ten one-line turns outweighed one huge tool
 * result; and because the cut moved every message, message N+1's history was
 * never message N's plus the new rows — so the provider's cache prefix broke
 * every single turn, on a conversation that had not actually changed.
 *
 * A checkpoint is the fix: summarize the old part ONCE, persist it
 * (memory/session-message-log.ts SessionCheckpointRow), and reuse it verbatim
 * until the tail grows enough to be worth re-cutting. The bytes sent for the
 * old part are then byte-identical message after message, which is what a
 * prefix cache needs — and the transcript itself is untouched, so the chat,
 * fork, export and recall still show everything.
 *
 * The turn-loop's own compaction (canonical-loop/turn-loop/compact-history.ts)
 * stays as the in-op emergency bound for a turn that overflows mid-flight.
 * This is the between-messages bound, and the two are deliberately different
 * questions: "does this request fit" vs "what is the stable view of the past".
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Session } from "../types.js";
import { totalTokens } from "./token-estimation.js";
import { LOCAL_SUMMARY_BUDGET } from "./summary-budget.js";
import { summarizeOldMessages } from "./compaction.js";
import { pruneFinishedTurnToolResults } from "./prune-tool-results.js";
import { shortenSpentAppRequests } from "./spent-app-requests.js";
import { dropNoopShellCalls } from "./noop-shell-calls.js";
import {
  CHECKPOINT_KEEP_RECENT,
  CHECKPOINT_REFRESH_MIN_GROWTH,
  conversationBudgetShare,
  finishedTurnPruneAtTokens,
} from "./compaction-policy.js";
import { createLogger } from "../logger.js";

const logger = createLogger("context-manager.checkpoint-history");

/** Characters a token, as estimateTokens counts them. */
const CHARS_PER_TOKEN = 3.5;

export interface CheckpointedHistory {
  /** What to send: [summary row?, ...verbatim tail]. */
  messages: ChatCompletionMessageParam[];
  /** Set when a NEW checkpoint was computed and should be persisted. */
  newCheckpoint?: { summary: string; coversThrough: number };
}

function summaryRow(summary: string): ChatCompletionMessageParam {
  return {
    role: "system",
    content: `[Earlier in this conversation]\n${summary}`,
  } as ChatCompletionMessageParam;
}

/** Is `msg` the row summaryRow made: the checkpoint's summary of the older messages? */
export function isCheckpointSummaryRow(msg: ChatCompletionMessageParam): boolean {
  const content = (msg as { content?: unknown }).content;
  return msg.role === "system" && typeof content === "string" && content.startsWith("[Earlier in this conversation]\n");
}

/**
 * The model's view of the past, without deciding anything — the common path:
 * tool output from finished turns stubbed (prune-tool-results.ts) and app
 * requests whose turn is over shortened (spent-app-requests.ts), then an
 * existing checkpoint applied. Both keep the row count, so the checkpoint's
 * coversThrough index still means the same rows.
 */
export function applyCheckpoint(
  messages: ChatCompletionMessageParam[],
  checkpoint: { summary: string; coversThrough: number } | undefined,
  // The window the view is sized for. Given, finished turns' tool output stays
  // whole until the conversation is past finishedTurnPruneAtTokens of it.
  windowTokens?: number,
): ChatCompletionMessageParam[] {
  const pruned = shortenSpentAppRequests(finishedTurnsPruned(messages, checkpoint, windowTokens));
  // Last, on the view: it changes the row count (noop-shell-calls.ts).
  if (!checkpoint || checkpoint.coversThrough <= 0 || checkpoint.coversThrough > pruned.length) return dropNoopShellCalls(pruned);
  return dropNoopShellCalls([summaryRow(checkpoint.summary), ...pruned.slice(checkpoint.coversThrough)]);
}

/**
 * Tool output from finished turns, stubbed only once the conversation (what is
 * left after the checkpoint) is past finishedTurnPruneAtTokens: a fixed size,
 * or toolRoundPruneAtPercent of a smaller window. Stubbing it from the second
 * message on, at any fill, made the model re-read a file it read one message
 * earlier; waiting for a share of a ~1M window alone let a chat re-send ~50k
 * tokens of old logs on every step (compaction-policy.ts). The view stays a
 * function of the history and the window, so the prefix changes only when the
 * line is crossed or a checkpoint is cut. Without a window: stubbed, as before.
 */
function finishedTurnsPruned(
  messages: ChatCompletionMessageParam[],
  checkpoint: { summary: string; coversThrough: number } | undefined,
  windowTokens: number | undefined,
): ChatCompletionMessageParam[] {
  if (windowTokens === undefined) return pruneFinishedTurnToolResults(messages);
  const covered = checkpoint && checkpoint.coversThrough > 0 && checkpoint.coversThrough <= messages.length;
  const view = covered ? [summaryRow(checkpoint.summary), ...messages.slice(checkpoint.coversThrough)] : messages;
  const due = totalTokens(view) >= finishedTurnPruneAtTokens(windowTokens);
  return due ? pruneFinishedTurnToolResults(messages) : messages;
}

/**
 * The view to send, plus a checkpoint to persist when one was just made.
 *
 * Pure w.r.t. the session: it never writes. The caller owns persistence, so a
 * failed summarize simply sends more history rather than corrupting a log.
 *
 * `windowIsGuess`: the window is a stand-in for a local model not measured yet
 * (resolveContextWindow's "floor" / "declared"). A cut made against it still
 * bounds THIS request, but is never offered for persistence: a saved
 * checkpoint is reused verbatim on every later turn, so one cut against the
 * 8,192 floor would outlive the guess (2026-12-11: 254 messages summarized to
 * a tail of 8 for a model serving 253,952).
 */
export async function checkpointedHistory(
  messages: ChatCompletionMessageParam[],
  session: Pick<Session, "compactionCheckpoint">,
  modelWindowTokens: number,
  opts: { windowIsGuess?: boolean; overheadTokens?: number; sessionId?: string } = {},
): Promise<CheckpointedHistory> {
  const existing = session.compactionCheckpoint;
  const applied = applyCheckpoint(messages, existing, modelWindowTokens);
  // The request carries the system prompt and tool schemas besides the
  // conversation (overheadTokens, when the session has measured them), so the
  // conversation's budget is the fold line less that.
  const budget = Math.floor(modelWindowTokens * conversationBudgetShare(modelWindowTokens)) - (opts.overheadTokens ?? 0);
  if (budget <= 0 || totalTokens(applied) <= budget) return { messages: applied };

  // Over budget. Re-cut only if the tail has actually grown since the last cut;
  // otherwise there is nothing new to fold in and re-summarizing would only
  // churn the prefix.
  const from = existing?.coversThrough ?? 0;
  const tailSinceCheckpoint = messages.length - from;
  const coversThrough = Math.max(from, messages.length - CHECKPOINT_KEEP_RECENT);
  // What the messages kept verbatim leave of the budget. A brief gets at most
  // half of it, and never the room the summary needs, so the folded chat is
  // under its line with space to grow before the next fold.
  const room = CHARS_PER_TOKEN * (budget - totalTokens(applyCheckpoint(messages, { summary: "", coversThrough }, modelWindowTokens)));
  const carryChars = Math.max(0, Math.floor(Math.min(room / 2, room - LOCAL_SUMMARY_BUDGET.replyChars)));
  // A brief carried under a larger model's window is what overfills this one:
  // that is worth a new cut however little the tail has grown.
  const outgrown = existing !== undefined && from <= messages.length
    && existing.summary.length > carryChars + 2 * LOCAL_SUMMARY_BUDGET.replyChars;
  if (!outgrown) {
    if (existing && tailSinceCheckpoint < CHECKPOINT_REFRESH_MIN_GROWTH) return { messages: applied };
    if (coversThrough <= from) return { messages: applied };
  }

  const summary = await summarizeOldMessages(messages.slice(0, coversThrough), { sessionId: opts.sessionId ?? null, carryChars });
  if (!summary) {
    // A failed summarize is not a reason to drop the user's conversation: send
    // what we have and let the turn-loop's in-op compaction bound the request.
    logger.info("summarize returned null — sending the un-checkpointed view");
    return { messages: applied };
  }
  const checkpoint = { summary, coversThrough };
  if (opts.windowIsGuess) {
    logger.info(`summarized ${coversThrough} messages for this request only (tail ${messages.length - coversThrough}): the window is a guess, so nothing is saved`);
    return { messages: applyCheckpoint(messages, checkpoint, modelWindowTokens) };
  }
  logger.info(`checkpointed ${coversThrough} messages (tail ${messages.length - coversThrough})`);
  return { messages: applyCheckpoint(messages, checkpoint, modelWindowTokens), newCheckpoint: checkpoint };
}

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
 *
 * The user's Compact button cuts the same checkpoint now instead of when the
 * conversation is over its budget (checkpointByHand). Either way a new cut reads
 * the summary before it and the rows since, so nothing that summary says goes.
 *
 * The next cut's summary is written ahead, after the turn that brings the
 * conversation near its budget (prepareCheckpoint), so the turn that crosses it
 * does not wait for one.
 */
import { createHash } from "node:crypto";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Session } from "../types.js";
import { messageTokens, totalTokens } from "./token-estimation.js";
import { summaryReplyChars } from "./summary-budget.js";
import { summarizeOldMessages } from "./compaction.js";
import { CHECKPOINT_SUMMARY_HEADER, splitOpeningBriefs, withoutCarriedBriefs } from "./opening-rows.js";
import { transcriptDigest } from "./transcript-digest.js";
import { sanitizeHistory } from "../providers/sanitize.js";
import { pruneFinishedTurnToolResults } from "./prune-tool-results.js";
import { shortenSpentAppRequests } from "./spent-app-requests.js";
import { dropNoopShellCalls } from "./noop-shell-calls.js";
import {
  CHECKPOINT_KEEP_RECENT,
  CHECKPOINT_REFRESH_MIN_GROWTH,
  conversationBudgetShare,
  finishedTurnPruneAtTokens,
  keptTailTokens,
  MANUAL_COMPACT_KEEP_RECENT,
  prepareSummaryAtTokens,
} from "./compaction-policy.js";
import { CHAT_ROW_PAIRING, wholeCallCut } from "./whole-calls.js";
import { PreparedSummaries, type PreparedSummary } from "./prepared-summary.js";
import { createLogger } from "../logger.js";
import { whileCompacting } from "../session/compaction-hold.js";

const logger = createLogger("context-manager.checkpoint-history");

/** Characters a token, as estimateTokens counts them. */
const CHARS_PER_TOKEN = 3.5;

type Checkpoint = NonNullable<Session["compactionCheckpoint"]>;

export interface CheckpointedHistory {
  /** What to send: [summary row?, ...verbatim tail]. */
  messages: ChatCompletionMessageParam[];
  /** Set when a NEW checkpoint was computed and should be persisted. */
  newCheckpoint?: Checkpoint;
}

function summaryRow(summary: string): ChatCompletionMessageParam {
  return {
    role: "system",
    content: CHECKPOINT_SUMMARY_HEADER + summary,
  } as ChatCompletionMessageParam;
}

/** Is `msg` the row summaryRow made: the checkpoint's summary of the older messages? */
export function isCheckpointSummaryRow(msg: ChatCompletionMessageParam): boolean {
  const content = (msg as { content?: unknown }).content;
  return msg.role === "system" && typeof content === "string" && content.startsWith(CHECKPOINT_SUMMARY_HEADER);
}

/** Whether `checkpoint` stands for rows that are all in `messages`. */
function covers(messages: ChatCompletionMessageParam[], checkpoint: Checkpoint | undefined): checkpoint is Checkpoint {
  return checkpoint !== undefined && checkpoint.coversThrough > 0 && checkpoint.coversThrough <= messages.length;
}

/** Where the rows kept beside the checkpoint start: where it was cut, or, for one
 *  stored when a cut could still fall inside a call's results, at that call. */
const keptFrom = (messages: ChatCompletionMessageParam[], checkpoint: Checkpoint): number =>
  wholeCallCut(messages, checkpoint.coversThrough, CHAT_ROW_PAIRING, "to-call");

/**
 * The checkpoint a chat keeps when its stored rows were cut short (a turn taken
 * back) or copied in part (a fork): none once a row it covers is gone. Kept, it
 * would tell the model of messages nobody has, and stand in for the wrong rows
 * as soon as new ones made up the count.
 */
export function checkpointStillCovering(stored: ChatCompletionMessageParam[], checkpoint: Checkpoint | undefined): Checkpoint | undefined {
  return covers(sanitizeHistory(stored), checkpoint) ? checkpoint : undefined;
}

/** The conversation as a new summary reads it: the briefs the chat opens on
 *  whole, what the checkpoint says, and the rows since. */
export function rowsSinceCheckpoint(messages: ChatCompletionMessageParam[], checkpoint: Checkpoint | undefined): ChatCompletionMessageParam[] {
  if (!covers(messages, checkpoint)) return messages;
  const { briefs } = splitOpeningBriefs(messages.slice(0, checkpoint.coversThrough));
  const said = withoutCarriedBriefs(checkpoint.summary, briefs);
  return [...briefs, ...(said ? [summaryRow(said)] : []), ...messages.slice(keptFrom(messages, checkpoint))];
}

/** What a cut at `coversThrough` summarizes. */
const rowsToFold = (messages: ChatCompletionMessageParam[], checkpoint: Checkpoint | undefined, coversThrough: number): ChatCompletionMessageParam[] =>
  rowsSinceCheckpoint(messages.slice(0, coversThrough), checkpoint);

/**
 * The model's view of the past, without deciding anything — the common path:
 * tool output from finished turns stubbed (prune-tool-results.ts) and app
 * requests whose turn is over shortened (spent-app-requests.ts), then an
 * existing checkpoint applied. Both keep the row count, so the checkpoint's
 * coversThrough index still means the same rows.
 */
export function applyCheckpoint(
  messages: ChatCompletionMessageParam[],
  checkpoint: Checkpoint | undefined,
  // The window the view is sized for. Given, finished turns' tool output stays
  // whole until the conversation is past finishedTurnPruneAtTokens of it.
  windowTokens?: number,
): ChatCompletionMessageParam[] {
  const pruned = shortenSpentAppRequests(finishedTurnsPruned(messages, checkpoint, windowTokens));
  // Last, on the view: it changes the row count (noop-shell-calls.ts).
  if (!covers(pruned, checkpoint)) return dropNoopShellCalls(pruned);
  return dropNoopShellCalls([summaryRow(checkpoint.summary), ...pruned.slice(keptFrom(pruned, checkpoint))]);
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
  checkpoint: Checkpoint | undefined,
  windowTokens: number | undefined,
): ChatCompletionMessageParam[] {
  if (windowTokens === undefined) return pruneFinishedTurnToolResults(messages);
  const view = covers(messages, checkpoint) ? [summaryRow(checkpoint.summary), ...messages.slice(keptFrom(messages, checkpoint))] : messages;
  const due = totalTokens(view) >= finishedTurnPruneAtTokens(windowTokens);
  return due ? pruneFinishedTurnToolResults(messages) : messages;
}

/** What a window leaves the conversation, and what else is known of the request. */
export interface CheckpointSizing {
  /** The window is a stand-in for one not measured yet (checkpointedHistory). */
  windowIsGuess?: boolean;
  /** What the request carries besides the conversation: the system prompt and
   *  tool schemas, when the session has measured them. */
  overheadTokens?: number;
}

/** The conversation's budget: the fold line less the request's other parts. */
const foldBudget = (modelWindowTokens: number, overheadTokens = 0): number =>
  Math.floor(modelWindowTokens * conversationBudgetShare(modelWindowTokens)) - overheadTokens;

/** Where the messages worth keeping verbatim start: at least the newest
 *  CHECKPOINT_KEEP_RECENT, and as many more as keptTailTokens has room for, up
 *  to half of what the conversation may be, so the fold leaves room to grow. */
function recentFrom(messages: ChatCompletionMessageParam[], existing: Checkpoint | undefined, modelWindowTokens: number, budget: number): number {
  const asSent = shortenSpentAppRequests(finishedTurnsPruned(messages, existing, modelWindowTokens));
  const conversation = totalTokens(applyCheckpoint(messages, existing, modelWindowTokens));
  let left = Math.min(keptTailTokens(modelWindowTokens, conversation), budget / 2);
  let start = messages.length;
  while (start > 0 && (left -= messageTokens(asSent[start - 1])) >= 0) start--;
  return Math.max(0, Math.min(start, messages.length - CHECKPOINT_KEEP_RECENT));
}

/** Where the next checkpoint cuts, and how long a brief it may carry; null when
 *  too little is new since the last one to be worth another. */
function nextCut(
  messages: ChatCompletionMessageParam[],
  existing: Checkpoint | undefined,
  modelWindowTokens: number,
  budget: number,
): { coversThrough: number; carryChars: number } | null {
  const replyChars = summaryReplyChars(modelWindowTokens);
  // Re-cut only if the tail has actually grown since the last cut;
  // otherwise there is nothing new to fold in and re-summarizing would only
  // churn the prefix.
  const from = existing?.coversThrough ?? 0;
  const tailSinceCheckpoint = messages.length - from;
  const start = existing && covers(messages, existing) ? keptFrom(messages, existing) : from;
  const keptTokens = (cut: number): number => totalTokens(applyCheckpoint(messages, { summary: "", coversThrough: cut }, modelWindowTokens));
  const coversThrough = automaticCut(messages, Math.max(from, recentFrom(messages, existing, modelWindowTokens, budget)), (cut) =>
    cut > start && keptTokens(cut) <= budget - replyChars / CHARS_PER_TOKEN);
  // What the messages kept verbatim leave of the budget. A brief gets at most
  // half of it, and never the room the summary needs, so the folded chat is
  // under its line with space to grow before the next fold.
  const room = CHARS_PER_TOKEN * (budget - keptTokens(coversThrough));
  const carryChars = Math.max(0, Math.floor(Math.min(room / 2, room - replyChars)));
  // A brief carried under a larger model's window is what overfills this one:
  // that is worth a new cut however little the tail has grown.
  const outgrown = existing !== undefined && from <= messages.length
    && existing.summary.length > carryChars + 2 * replyChars;
  // Nor does a stored cut that split a call wait: whole again, it is what no longer fits.
  if (!outgrown) {
    if (existing && start === from && tailSinceCheckpoint < CHECKPOINT_REFRESH_MIN_GROWTH) return null;
    if (coversThrough <= from) return null;
  }
  return { coversThrough, carryChars };
}

/**
 * The view a message sends when it needs no new checkpoint, or null when it
 * does. Never summarizes: it is how the conversation a chat's next message
 * will replay is known before the message comes
 * (agent-request/prepare-request/opening-while-idle.ts).
 */
export function standingHistory(
  messages: ChatCompletionMessageParam[],
  session: Pick<Session, "compactionCheckpoint">,
  modelWindowTokens: number,
  opts: CheckpointSizing = {},
): ChatCompletionMessageParam[] | null {
  const applied = applyCheckpoint(messages, session.compactionCheckpoint, modelWindowTokens);
  const budget = foldBudget(modelWindowTokens, opts.overheadTokens);
  return budget <= 0 || totalTokens(applied) <= budget ? applied : null;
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
  opts: CheckpointSizing & { sessionId?: string } = {},
): Promise<CheckpointedHistory> {
  const existing = session.compactionCheckpoint;
  const applied = applyCheckpoint(messages, existing, modelWindowTokens);
  const budget = foldBudget(modelWindowTokens, opts.overheadTokens);
  if (budget <= 0 || totalTokens(applied) <= budget) return { messages: applied };

  const fold = (checkpoint: Checkpoint): CheckpointedHistory => {
    const { coversThrough } = checkpoint;
    const view = applyCheckpoint(messages, checkpoint, modelWindowTokens);
    if (opts.windowIsGuess) {
      logger.info(`summarized ${coversThrough} messages for this request only (tail ${messages.length - coversThrough}): the window is a guess, so nothing is saved`);
      return { messages: view };
    }
    logger.info(`checkpointed ${coversThrough} messages (tail ${messages.length - coversThrough})`);
    return { messages: view, newCheckpoint: checkpoint };
  };
  // Written ahead: used as it is, or, when it is still being written, waited
  // for, which is shorter than starting another.
  const ahead = opts.sessionId ? preparedFor(opts.sessionId, messages, existing) : null;
  if (ahead) {
    const summary = ahead.text ?? await whileCompacting(opts.sessionId, () => ahead.written);
    if (!summary) return { messages: applied }; // this turn's one attempt, as below
    const checkpoint = { summary, coversThrough: ahead.cut.coversThrough };
    if (fitsFolded(messages, checkpoint, modelWindowTokens, budget)) return fold(checkpoint);
  }

  const cut = nextCut(messages, existing, modelWindowTokens, budget);
  if (!cut) return { messages: applied };
  const { coversThrough, carryChars } = cut;
  const summary = await whileCompacting(opts.sessionId, () =>
    summarizeOldMessages(rowsToFold(messages, existing, coversThrough), { sessionId: opts.sessionId ?? null, windowTokens: modelWindowTokens, carryChars }));
  if (!summary) {
    // A failed summarize is not a reason to drop the user's conversation: send
    // what we have and let the turn-loop's in-op compaction bound the request.
    logger.info("summarize returned null — sending the un-checkpointed view");
    return { messages: applied };
  }
  return fold({ summary, coversThrough });
}

/** What a summary written ahead was made from. */
interface CheckpointCut {
  coversThrough: number;
  /** The covered rows' content: a turn taken back or a message changed since
   *  leaves the count right and the rows wrong. */
  rows: string;
  existing: Checkpoint | undefined;
}

/** Each chat's next checkpoint, written ahead. It stays until the chat's own
 *  checkpoint moves on: a caller that saves none (a spoken turn) reads it again. */
const prepared = new PreparedSummaries<CheckpointCut>();

function rowsHash(messages: ChatCompletionMessageParam[], count: number): string {
  const hash = createHash("sha256");
  for (const m of messages.slice(0, count)) hash.update(JSON.stringify(m)).update("\n");
  return hash.digest("hex");
}

/** The chat's prepared summary, when it still stands for the head of `messages`
 *  and was made from the checkpoint the chat has now. */
function preparedFor(sessionId: string, messages: ChatCompletionMessageParam[], existing: Checkpoint | undefined): PreparedSummary<CheckpointCut> | null {
  const ahead = prepared.get(sessionId);
  if (!ahead) return null;
  const { coversThrough, rows, existing: from } = ahead.cut;
  if (from?.summary !== existing?.summary || from?.coversThrough !== existing?.coversThrough) return null;
  if (coversThrough > messages.length || rowsHash(messages, coversThrough) !== rows) return null;
  return ahead;
}

const fitsFolded = (messages: ChatCompletionMessageParam[], checkpoint: Checkpoint, modelWindowTokens: number, budget: number): boolean =>
  totalTokens(applyCheckpoint(messages, checkpoint, modelWindowTokens)) <= budget;

/**
 * Write the summary the chat's next checkpoint will need, once the conversation
 * is near its budget (prepareSummaryAtTokens): the cut checkpointedHistory would
 * make now. Nothing changes until that is over budget and takes it. Resolves
 * when it is written, given up or not due; never rejects over a failed summary.
 *
 * Not against a guessed window: the cut would be the guess's.
 */
export async function prepareCheckpoint(
  messages: ChatCompletionMessageParam[],
  session: Pick<Session, "compactionCheckpoint">,
  modelWindowTokens: number,
  opts: CheckpointSizing & {
    sessionId: string;
    /** Gives the summary up while it is unwritten. */
    signal?: AbortSignal;
    /** Awaited before the model is asked: a local model's quiet moment. */
    holdUntil?: (signal: AbortSignal) => Promise<unknown>;
  },
): Promise<void> {
  const { sessionId, holdUntil } = opts;
  const existing = session.compactionCheckpoint;
  const budget = foldBudget(modelWindowTokens, opts.overheadTokens);
  if (opts.windowIsGuess || budget <= 0) return;
  const used = totalTokens(applyCheckpoint(messages, existing, modelWindowTokens)) + (opts.overheadTokens ?? 0);
  if (used < prepareSummaryAtTokens(modelWindowTokens).betweenMessages) return;
  const held = preparedFor(sessionId, messages, existing);
  if (held && (!held.text || fitsFolded(messages, { summary: held.text, coversThrough: held.cut.coversThrough }, modelWindowTokens, budget))) {
    await held.written;
    return;
  }
  const cut = nextCut(messages, existing, modelWindowTokens, budget);
  if (!cut) return;
  const { coversThrough, carryChars } = cut;
  await prepared.start(sessionId, { coversThrough, rows: rowsHash(messages, coversThrough), existing }, async (signal) => {
    await holdUntil?.(signal);
    if (signal.aborted) return null;
    return summarizeOldMessages(rowsToFold(messages, existing, coversThrough), { sessionId, windowTokens: modelWindowTokens, carryChars, signal });
  }, { signal: opts.signal })?.written;
}

/**
 * Where the automatic cut falls: at `newest`, unless that is inside a call's
 * results. Then at the call, which keeps them, or past them all when `fits` says
 * that is too much to keep: the summary covers them then.
 */
function automaticCut(messages: ChatCompletionMessageParam[], newest: number, fits: (cut: number) => boolean): number {
  const atCall = wholeCallCut(messages, newest, CHAT_ROW_PAIRING, "to-call");
  return atCall === newest || fits(atCall) ? atCall : wholeCallCut(messages, newest, CHAT_ROW_PAIRING, "past-results");
}

/**
 * Where a compact by hand cuts: the newest MANUAL_COMPACT_KEEP_RECENT rows stay
 * (at least five, in a short chat), from the next user message on. With none
 * among them, from the next row that is no tool's result, and with none of those
 * either, from the call before. Never inside a call's results (whole-calls.ts). Null when the checkpoint already covers that much.
 */
export function manualCut(messages: ChatCompletionMessageParam[], checkpoint: Checkpoint | undefined): number | null {
  const keep = Math.min(MANUAL_COMPACT_KEEP_RECENT, Math.max(5, messages.length - 5));
  const start = Math.max(0, messages.length - keep);
  const next = (is: (m: ChatCompletionMessageParam) => boolean): number => messages.findIndex((m, i) => i >= start && is(m));
  const cut = wholeCallCut(messages, [next((m) => m.role === "user"), next((m) => m.role !== "tool")].find((i) => i !== -1)
    ?? messages.findLastIndex((m) => m.role !== "tool"), CHAT_ROW_PAIRING, "to-call");
  return cut > (covers(messages, checkpoint) ? checkpoint.coversThrough : 0) ? cut : null;
}

/** The checkpoint the user asked for, whatever the budget, or null when there is
 *  nothing older left to fold. It never fails for want of a model: the digest
 *  stands in for a summary nobody wrote. The caller saves it. */
export async function checkpointByHand(messages: ChatCompletionMessageParam[], existing: Checkpoint | undefined, sessionId: string): Promise<Checkpoint | null> {
  const coversThrough = manualCut(messages, existing);
  if (coversThrough === null) return null;
  const older = rowsToFold(messages, existing, coversThrough);
  const summary = await summarizeOldMessages(older, { sessionId }) ?? transcriptDigest(older);
  return { summary, coversThrough };
}

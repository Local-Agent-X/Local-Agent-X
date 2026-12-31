// Ephemeral context-window compaction for the canonical loop. The loop replays
// full op_messages every turn; on a long op that eventually overruns the model's
// window. This reshapes the per-turn message view (NEVER op_messages on disk):
// when usage crosses the provider-aware threshold, older turns are replaced by an
// LLM summary and only the recent turns are kept verbatim. Once summarized, an
// op stays summarized: the summary is pinned (compact-summary-cache.ts) and
// folded in front of every later view.
//
// Policy (thresholds, window table, the summarizer) is the canonical
// context-manager subsystem; this module is the CanonicalMessage adapter +
// tool-pairing-safe splitter. A no-op under threshold (the common path), so it
// only pays the summarization cost when actually near the window.

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { CanonicalMessage } from "../contract-types.js";
import type { LastTurnUsage } from "../op-usage.js";
import { contextStatusForTokens, getContextStatus } from "../../context-manager/status.js";
import { compactionTriggers, FITTED_SHARE, prepareSummaryAtTokens, PRUNE_BATCH_MIN_RECLAIM_TOKENS, toolRoundPruneAtPercent, turnCompactionKeepLast, turnTailBudgetTokens } from "../../context-manager/compaction-policy.js";
import { wholeCallCut, type ToolPairing } from "../../context-manager/whole-calls.js";
import { messageTokens, tokensInChars } from "../../context-manager/token-estimation.js";
import { summaryReplyChars } from "../../context-manager/summary-budget.js";
import type { AnthropicBillingLane } from "../../context-manager/effective-window.js";
import type { TokenAnchor } from "../../context-manager/token-estimation.js";
import { locateAnchor, withoutPicturesGone } from "./usage-anchor.js";
import { summarizeOldMessages } from "../../context-manager/compaction.js";
import { clearSummaryCache, pinSummary, pinnedSummary, type PinnedSummary } from "./compact-summary-cache.js";
import { dropHeadSummary, headSummaryAhead, startHeadSummary } from "./compact-summary-ahead.js";
import { isSummaryRow, summaryBlock, withSummaryBlock } from "./summary-row.js";
import { changedFilesCarry } from "./changed-files-line.js";
import {
  type ForcedCompaction,
  breakerGate,
  consumeForcedCompaction,
  recordBreakerFailure,
  recordBreakerSuccess,
} from "./compact-breaker.js";
import { prunedBoundaryId, pruneToolRounds } from "./prune-tool-rounds.js";
import { cutResultsToFit, resultCutsKey, withResultCuts } from "./fit-tool-results.js";
import { extractText, extractToolResultText } from "./content-extract.js";
import { pictureTokens } from "./row-pictures.js";
import { shapeWithScreenshots, type ScreenshotsLeftOut } from "./supersede-screenshots.js";
import { isHarnessRowKind, markHarnessRow } from "../../harness-rows.js";
import { TOOL_RESULT_ROW_PREFIX } from "../../harness-text.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("canonical-loop.compact-history");

// Project canonical rows to the OpenAI-ish shape the context-manager helpers
// read. Lossy by design, but never EMPTY: token counting and the summarizer
// transcript must see tool payloads or a tool-heavy op under-counts and never
// compacts. tool_result payloads live under `content.result` (dispatch-tools.ts)
// or `content.text` (re-seeded history; extractToolResultText reads both) and
// assistant tool calls under `content.toolCalls` (seed-messages.ts) — both
// are surfaced here. tool_result/control collapse to user text so we never need
// a tool_call_id; this projection is never sent to a provider.
export function toChatParams(messages: CanonicalMessage[]): ChatCompletionMessageParam[] {
  return messages.map((m): ChatCompletionMessageParam => {
    switch (m.role) {
      case "system": return { role: "system", content: extractText(m.content) };
      case "assistant": return { role: "assistant", content: assistantText(m.content) };
      case "tool_result": return { role: "user", content: `${TOOL_RESULT_ROW_PREFIX} ${extractToolResultText(m.content)}` };
      default: return userRow(m); // user + control
    }
  });
}

/** A row in the user's role. One the harness wrote keeps its mark: without it a
 *  long op's digests and nudges read as the user's words, and the summarizer was
 *  shown those in place of the work (context-manager/compaction.ts). */
function userRow(m: CanonicalMessage): ChatCompletionMessageParam {
  const row: ChatCompletionMessageParam = { role: "user", content: extractText(m.content) };
  const kind = (m.content as { kind?: unknown } | null | undefined)?.kind;
  return m.role === "user" && isHarnessRowKind(kind) ? markHarnessRow(row, kind) : row;
}

// Assistant rows carry their tool invocations under `content.toolCalls`; the
// plain text alone blanks a tool-only turn. Append a compact one-line-per-call
// marker so the estimator and summarizer SEE the calls (lossy but non-empty).
function assistantText(content: unknown): string {
  const text = extractText(content);
  const calls =
    content && typeof content === "object"
      ? (content as { toolCalls?: unknown }).toolCalls
      : undefined;
  if (!Array.isArray(calls) || calls.length === 0) return text;
  const markers = calls
    .map((c) => {
      const call = (c ?? {}) as { name?: unknown; arguments?: unknown };
      const name = typeof call.name === "string" ? call.name : "tool";
      const args = typeof call.arguments === "string" ? call.arguments : "";
      const short = args.length > 200 ? `${args.slice(0, 200)}…` : args;
      return `[called ${name}(${short})]`;
    })
    .join("\n");
  return text ? `${text}\n${markers}` : markers;
}

/** The op's rows, for wholeCallCut. */
const OP_ROW_PAIRING: ToolPairing<CanonicalMessage> = {
  calls: (row) => row.role === "assistant" ? toolCallIds(row.content) : [],
  answers: (row) => row.role === "tool_result" ? (row.content as { toolCallId?: string } | null)?.toolCallId : undefined,
};

function toolCallIds(content: unknown): string[] {
  const calls = (content as { toolCalls?: unknown } | null | undefined)?.toolCalls;
  return Array.isArray(calls) ? calls.flatMap((call: { id?: unknown } | null) => typeof call?.id === "string" ? [call.id] : []) : [];
}

// Index at which the kept-verbatim tail begins, chosen at a TURN boundary so a
// tool cycle (assistant tool_use → tool_result) is never split — splitting one
// orphans the tool_result and the provider rejects the turn. The tail must never
// START on a `tool_result` (its assistant tool_use would be stranded in the
// summarized head) nor on a mid-cycle `control` row. Both a `user` row and an
// `assistant` row are safe turn-starts: an assistant's tool_results always come
// AFTER it, so splitting on the assistant keeps the pair together. We walk back
// only OFF tool_result/control rows onto the nearest such turn-start — NOT all
// the way to a `user` row, which on a long single-user op is the lone seed at
// index 0, collapsing compaction to a no-op (the very bug this exists to fix).
// Returns 0 when there's nothing safe to compact (caller leaves history intact).
export function safeSplitIndex(messages: CanonicalMessage[], keepLast: number): number {
  return messages.length <= keepLast + 2 ? 0 : safeSplitIndexUnbounded(messages, keepLast);
}

// Where a turn's real usage sits on a view is usage-anchor.ts's; re-exported so
// callers keep importing it from here.
export { locateAnchor } from "./usage-anchor.js";

// The compaction circuit breaker and the forced-compaction marker live in
// compact-breaker.ts; re-exported so callers keep importing
// them from here.
export { forceCompactNext, compactionBreakerState } from "./compact-breaker.js";

/**
 * The earliest safe split whose tail sits under the compaction band, so the
 * tail is as long as the window allows. Tail size shrinks as the split moves
 * right, so the fit is monotone and a binary search over keep counts finds it.
 * Never keeps less than the last turn.
 */
function largestFittingSplit(messages: CanonicalMessage[], model: string, baselineTokens: number, transport: AnthropicBillingLane, leftOut: ReadonlySet<string>): number {
  const fits = (split: number) => !statusOfView(messages.slice(split), leftOut, model, null, transport, baselineTokens).shouldCompact;
  // At least one row is elided: a split of 0 would keep the view that must shrink.
  const splitFor = (keep: number) => safeSplitIndexUnbounded(messages, keep) || wholeCallCut(messages, 1, OP_ROW_PAIRING, "past-results");
  let lo = 1;
  let hi = messages.length - 1;
  let best = splitFor(1);
  while (lo <= hi) {
    const keep = (lo + hi) >> 1;
    const split = splitFor(keep);
    if (fits(split)) { best = split; lo = keep + 1; } else { hi = keep - 1; }
  }
  return best;
}

/** safeSplitIndex without its short-history guard: callers here already decided to compact. */
function safeSplitIndexUnbounded(messages: CanonicalMessage[], keepLast: number): number {
  let idx = messages.length - keepLast;
  while (idx > 0 && (messages[idx].role === "tool_result" || messages[idx].role === "control")) idx--;
  // A message the user sent while the tools ran can stand between their results.
  return wholeCallCut(messages, idx, OP_ROW_PAIRING, "to-call");
}

export interface CompactHistoryResult {
  messages: CanonicalMessage[];
  /**
   * True when the view differs from the op's rows as stored (a summary stands
   * in front, or older tool output is stubbed). The caller stamps this onto
   * the committed provider_state so later turns know what this turn's recorded
   * usage measured.
   */
  compacted: boolean;
  /** The last row the tool-round prune stubbed, when it is still in the view:
   *  stable until the next batch, so a provider can cache up to it. */
  cacheFrontierMessageId?: string;
  /**
   * Names the reshaping this view carries: where the stubbing stops and which
   * summary stands in front ("" for none). Two views of one op with the same
   * shape differ only by the rows appended between them, so the next turn can
   * tell that this turn's recorded usage measured a prefix of the view it is
   * sizing, and size by it. Absent when no later view can be matched to this
   * one: the head was dropped without a summary, or the caller keeps no state
   * (no opId) and the view was reshaped.
   */
  viewShape?: string;
  /** This step changed rows an earlier request sent: a prune batch, a new
   *  summary, a cut, or old pictures dropped to make room. What was cached or
   *  bound to them is gone, so every old screenshot goes with it. */
  rewritten: boolean;
}

const NO_SCREENSHOTS: ScreenshotsLeftOut = { leftOut: new Map(), waiting: new Set() };

/** How full the window is with this view. The text estimate reads no picture,
 *  so the ones that are sent are added to it. */
function statusOfView(
  view: CanonicalMessage[],
  leftOut: ReadonlySet<string>,
  model: string,
  anchor: TokenAnchor | null,
  transport: AnthropicBillingLane,
  baselineTokens: number,
): ReturnType<typeof getContextStatus> {
  const pictures = pictureTokens(anchor ? view.slice(anchor.estimateFrom) : view, leftOut);
  return getContextStatus(
    toChatParams(view), model, anchor ? { ...anchor, anchorTokens: anchor.anchorTokens + pictures } : undefined, transport, baselineTokens + pictures);
}

/** The shape of an op's view as its pins stand (CompactHistoryResult.viewShape),
 *  whatever screenshots are left out of it. */
function viewShape(opId: string | undefined, pin: PinnedSummary | null): string {
  const boundary = (opId && prunedBoundaryId(opId)) || "";
  const cuts = resultCutsKey(opId);
  return boundary || pin || cuts ? `${boundary}|${pin?.key ?? ""}${cuts ? `|${cuts}` : ""}` : "";
}

/** FITTED_SHARE for a refusal that names no size. */
const FITTED_SHARE_SIZE_UNSAID = 0.5;

/** Whether a view freed of its old pictures is far enough under "Compact at" to
 *  be worth the rewrite: a prune batch's floor, or a tenth of a small window.
 *  One picture at a time landed just under the line and changed the history on
 *  nearly every step (39 to 46 of a 200k Claude task, 2026-12-30). */
function leavesRoom(lean: ReturnType<typeof getContextStatus>): boolean {
  const line = (lean.maxTokens * compactionTriggers(lean.maxTokens).compactAt) / 100;
  return line - lean.usedTokens >= Math.min(PRUNE_BATCH_MIN_RECLAIM_TOKENS, lean.maxTokens / 10);
}

/** opId → what the last view handed out was estimated at. A refusal counts THAT
 *  request, while the pass answering it starts from a view already rebuilt. */
const lastViewEstimate = new Map<string, number>();
const MAX_TRACKED_OPS = 500;

function estimateView(rows: CanonicalMessage[], leftOut: ReadonlySet<string>): number {
  return toChatParams(rows).reduce((sum, p) => sum + messageTokens(p), pictureTokens(rows, leftOut));
}

function noteViewEstimate(opId: string | undefined, rows: CanonicalMessage[], leftOut: ReadonlySet<string>): void {
  if (!opId) return;
  lastViewEstimate.delete(opId);
  lastViewEstimate.set(opId, estimateView(rows, leftOut));
  if (lastViewEstimate.size > MAX_TRACKED_OPS) lastViewEstimate.delete(lastViewEstimate.keys().next().value as string);
}

/**
 * Real tokens for each estimated one, at least 1. The characters estimate reads
 * link- and code-heavy text up to half low, so it is held against the best count
 * there is of the view it was made from: the refusal's own, the provider's
 * usage behind `status`, or, for a refusal that names no size, the budget the
 * request was refused for exceeding.
 */
function undercountOf(
  beforeTokens: number,
  status: ReturnType<typeof getContextStatus>,
  refused: ForcedCompaction["refused"],
  baselineTokens: number,
  opId: string | undefined,
): number {
  const denser = (real: number, estimated: number) => real / Math.max(1, estimated + baselineTokens);
  return Math.max(
    1,
    denser(status.usedTokens, beforeTokens),
    refused ? denser(refused.promptTokens ?? status.maxTokens, (opId && lastViewEstimate.get(opId)) || beforeTokens) : 0,
  );
}

/**
 * The view cut to what the model really holds (undercountOf). A refusal that
 * names no size says only the least the request can have been, so the view is
 * cut further.
 */
function fitToWindow(
  next: CanonicalMessage[],
  before: CanonicalMessage[],
  status: ReturnType<typeof getContextStatus>,
  refused: ForcedCompaction["refused"],
  baselineTokens: number,
  opId: string | undefined,
  stored: CanonicalMessage[],
  leftOut: ReadonlySet<string>,
): CanonicalMessage[] {
  const scale = undercountOf(estimateView(before, leftOut), status, refused, baselineTokens, opId);
  const share = refused && refused.promptTokens === undefined ? FITTED_SHARE_SIZE_UNSAID : FITTED_SHARE;
  const budget = Math.floor((status.maxTokens * share) / scale) - baselineTokens;
  return cutResultsToFit(next, estimateView(next, leftOut), budget, opId, stored);
}

/**
 * The view for this turn: the op's pinned summary in front when it has one
 * (compact-summary-cache.ts), older rounds' tool output stubbed in batches once
 * the view is past toolRoundPruneAtPercent (prune-tool-rounds.ts), and, when
 * what is then in view reaches "Compact at", a new summary of the head.
 *
 * Every decision here is made on the view the model would be sent as things
 * stand, never on the raw replay: an op that was summarized is over the line
 * forever when measured whole, and measuring it whole is what re-summarized a
 * long op every few rounds and kept it in the tightest keep tier.
 * Pruning first is what keeps a long tool loop out of the summarizer: the bulk
 * of an op is file dumps, and those come back by re-reading, not by summary.
 */
export async function compactHistory(
  stored: CanonicalMessage[],
  model: string,
  // Real usage of the op's last recorded turn (op-usage.ts lastTurnUsage).
  // Absent, or measured on a view of another shape → pure estimate.
  usage?: LastTurnUsage | null,
  // Threads the op's pins and the circuit breaker. Absent → stateless.
  opId?: string,
  // Baseline token cost (system prompt + tool manifest + memory) the adapter
  // sends outside `messages`. Added to the estimate when there is no anchor, so
  // chat sizing accounts for the ~147k the pure estimate can't see. 0 → off.
  baselineTokens = 0,
  sessionBacked = true,
  // The op's Anthropic billing lane (resolve-transport.ts opAnthropicTransport)
  // — sizes the window the view must fit. Omitted → the subscription lane,
  // the smaller window.
  transport: AnthropicBillingLane = "cli",
  // The op's screenshots this step leaves out, and the old ones still sent.
  // Their pictures are still on the rows here and the caller takes them off
  // the result, so a stub says the same size of a row on every step.
  screenshots: ScreenshotsLeftOut = NO_SCREENSHOTS,
  // The op's provider takes a second request beside the op's own
  // (prepared-summary.ts writesAheadMidTask): the next summary may be written
  // ahead of the line.
  mayWriteAhead = false,
): Promise<CompactHistoryResult> {
  // Consume the overflow-recovery marker (set once per provider overflow), then
  // the breaker gate: while tripped it short-circuits, except on every
  // PROBE_INTERVAL-th call (a recovery probe) and when forced.
  const forcing = consumeForcedCompaction(opId);
  const forced = forcing !== null;
  // Results an earlier view of this op had to cut stay cut (fit-tool-results.ts).
  const messages = withResultCuts(stored, opId);
  const gate = breakerGate(opId, forced);
  // NEVER keep the pin on a forced pass. `forced` means the provider already
  // rejected this conversation as over-window (adapter-throw-recovery.ts), and
  // the retry deliberately appends nothing — so the pinned view is the exact
  // view that just overflowed, and the retry cap would exhaust on identical
  // payloads. Dropped, the pass below summarizes from the smaller keep tier.
  if (forced && opId) { clearSummaryCache(opId); dropHeadSummary(opId); }
  const pin = opId ? pinnedSummary(opId, messages) : null;
  let leftOut: ReadonlySet<string> = new Set(screenshots.leftOut.keys());
  const shape = shapeWithScreenshots(viewShape(opId, pin), screenshots.rewrittenThrough);
  const inView = (rows: CanonicalMessage[]) => (pin ? withSummaryBlock(rows.slice(pin.covered), pin.block) : rows);
  // The last turn's usage counts a view by the provider's own tokens. It
  // sizes this one only when that view had this shape: then it is a prefix of
  // this one but for the pictures gone since, and only the rows since are
  // estimated.
  const sizeOf = (view: CanonicalMessage[], shapeHeld: boolean) => {
    const anchor = usage && shapeHeld && (usage.viewShape ?? "") === shape ? withoutPicturesGone(locateAnchor(view, usage), view, stored, screenshots.leftOut) : null;
    return statusOfView(view, leftOut, model, anchor, transport, baselineTokens);
  };
  const pruned = pruneToolRounds(messages, opId, (rows) => {
    const status = sizeOf(inView(rows), true);
    return status.percentage >= toolRoundPruneAtPercent(status.maxTokens);
  }, pin?.covered ?? 0, { leftOut, waiting: screenshots.waiting });
  const view = inView(pruned.messages);
  let status = sizeOf(view, !pruned.batchTaken);
  let rewritten = pruned.batchTaken;
  // Old pictures go with any rewrite, and before a summary where that leaves
  // room for the steps after it. Where it does not, the summary takes them.
  const withWaiting = new Set([...leftOut, ...screenshots.waiting]);
  const freed = pictureTokens(view.filter((m) => screenshots.waiting.has(m.messageId)));
  const lean = freed > 0 ? contextStatusForTokens(status.usedTokens - freed, model, transport) : status;
  if (freed > 0 && (rewritten || forced || (status.shouldCompact && leavesRoom(lean)))) {
    leftOut = withWaiting;
    status = lean;
    rewritten = true;
  }
  const done = (out: CanonicalMessage[], compacted: boolean, outShape: string | undefined): CompactHistoryResult => {
    noteViewEstimate(opId, out, leftOut);
    const frontier = pruned.frontierMessageId;
    const kept = frontier !== undefined && out.some((m) => m.messageId === frontier);
    return {
      messages: out,
      compacted,
      rewritten,
      ...(kept ? { cacheFrontierMessageId: frontier } : {}),
      ...(outShape !== undefined ? { viewShape: outShape } : {}),
    };
  };
  const asItStands = () => {
    const reshaped = pin !== null || pruned.changed || messages !== stored;
    return done(view, reshaped, opId || !reshaped ? viewShape(opId, pin) : undefined);
  };
  const summarize = (at: SummarizeRequest["status"]): SummarizeRequest =>
    ({ rows: pruned.messages, view, pin, status: at, forced, refused: forcing?.refused, gate, model, opId, baselineTokens, sessionBacked, transport, leftOut: withWaiting });
  if (!forced && !status.shouldCompact) {
    if (mayWriteAhead && status.usedTokens >= prepareSummaryAtTokens(status.maxTokens).midTask) writeHeadAhead(summarize(status));
    return asItStands();
  }
  // A tripped breaker skips the SUMMARIZER, never the fit. Past the critical
  // band the view must shrink with or without a summary; returning it whole
  // guaranteed a refused send and a forced retry every time the breaker was
  // open (two-bucket, 2026-09-17).
  if (gate.skip && !status.forceCompact) return asItStands();
  // The view must still shrink when it was past the critical band with them.
  status = { ...lean, forceCompact: status.forceCompact };
  const sent = leftOut;
  leftOut = withWaiting;
  const next = await summarizeHead(summarize(status));
  // Dropping history is not always enough: one step's results can outgrow the
  // window alone, and then the view is still refused whatever was summarized.
  const mustFit = forcing?.refused !== undefined || status.forceCompact;
  const shrunk = next?.messages ?? view;
  const fitted = mustFit ? fitToWindow(shrunk, view, status, forcing?.refused, baselineTokens, opId, stored, leftOut) : shrunk;
  if (!next && fitted === view) {
    leftOut = sent;
    return asItStands();
  }
  rewritten = true;
  const pinned = next?.pinned && opId ? pinnedSummary(opId, messages) : null;
  const matchable = opId !== undefined && (next ? pinned !== null : true);
  return done(fitted, true, matchable ? viewShape(opId, next ? pinned : pin) : undefined);
}

interface SummarizeRequest {
  /** Every row of the op, older rounds' tool output already stubbed. */
  rows: CanonicalMessage[];
  /** What the model would be sent as things stand: the view that must shrink. */
  view: CanonicalMessage[];
  pin: PinnedSummary | null;
  status: ReturnType<typeof getContextStatus>;
  forced: boolean;
  /** Set when the pass answers a refused request. */
  refused: ForcedCompaction["refused"];
  gate: { skip: boolean; tripped: boolean };
  model: string;
  opId: string | undefined;
  baselineTokens: number;
  sessionBacked: boolean;
  transport: AnthropicBillingLane;
  /** Rows whose picture is not sent. */
  leftOut: ReadonlySet<string>;
}

/** What opens the segment handed to the summarizer when the op already has a summary. */
const PRIOR_SUMMARY_LEAD = "Summary of the conversation before this segment. Carry forward everything in it that still matters:\n";

/** Where the head to summarize ends, and what the summarizer reads of it. Null
 *  when there is no safe split past what is already summarized. */
function headToSummarize({ rows, view, pin, status, forced, refused, opId, baselineTokens, leftOut }: SummarizeRequest): { splitIdx: number; segment: ChatCompletionMessageParam[] } | null {
  // Keep tiers (incl. the forced/overflow aggressive minimum) are policy —
  // context-manager/compaction-policy.ts owns the values.
  const keepLast = turnCompactionKeepLast(status.percentage, forced);
  const inView = estimateView(view, leftOut);
  const tailBudget = turnTailBudgetTokens({
    percentage: status.percentage,
    windowTokens: status.maxTokens,
    conversationTokens: inView,
    baselineTokens,
    summaryTokens: tokensInChars(summaryReplyChars(status.maxTokens)),
    undercount: undercountOf(inView, status, refused, baselineTokens, opId),
    ...(forced ? { forced: refused ? (refused.again ? "again" as const : "once" as const) : "refresh" as const } : {}),
  });
  const splitIdx = Math.min(safeSplitIndex(rows, keepLast), tailBudgetSplit(rows, toChatParams(rows), tailBudget, leftOut));
  const covered = pin?.covered ?? 0;
  if (splitIdx <= covered) return null;
  const since = toChatParams(rows.slice(covered, splitIdx));
  return { splitIdx, segment: pin ? [{ role: "user", content: PRIOR_SUMMARY_LEAD + pin.summary }, ...since] : since };
}

const askForSummary = (segment: ChatCompletionMessageParam[], { status }: SummarizeRequest, signal?: AbortSignal): Promise<string | null> =>
  summarizeOldMessages(segment, { sessionId: null /* the op's launch runs it as its chat's work (scheduler.ts) */, windowTokens: status.maxTokens, ...(signal ? { signal } : {}) });

/** Start the summary the op will need at "Compact at", unless one that still
 *  fits is there or on its way. Not while the breaker is tripped. */
function writeHeadAhead(req: SummarizeRequest): void {
  const { opId, rows, pin, gate } = req;
  if (!opId || gate.tripped || headSummaryAhead(opId, rows, pin)) return;
  const head = headToSummarize(req);
  if (head) startHeadSummary(opId, rows, pin, head.splitIdx, (signal) => askForSummary(head.segment, req, signal));
}

/**
 * The view with the summary written ahead in front, pinned: at once when it is
 * finished, and when it is still being written, as soon as it is. "failed" when
 * it came to nothing while this round waited (the breaker has counted it). Null
 * when there is none to use: none was started, the head is another one, the
 * breaker is probing, or the view would still be over the line with it.
 */
async function headFromAhead(req: SummarizeRequest): Promise<{ messages: CanonicalMessage[]; pinned: boolean } | "failed" | null> {
  const { opId, rows, pin, forced, gate, leftOut } = req;
  const ahead = opId && !forced && !gate.tripped ? headSummaryAhead(opId, rows, pin) : null;
  if (!opId || !ahead) return null;
  const summary = ahead.text ?? await ahead.written;
  if (!summary) return "failed";
  dropHeadSummary(opId);
  const { covered } = ahead.cut;
  const recent = rows.slice(covered);
  const block = summaryBlock(rows.slice(0, covered), recent, summary, changedFilesCarry(opId), req.sessionBacked);
  const messages = withSummaryBlock(recent, block);
  if (statusOfView(messages, leftOut, req.model, null, req.transport, req.baselineTokens).shouldCompact) return null;
  recordBreakerSuccess(opId, false);
  pinSummary(opId, rows, covered, summary, block);
  return { messages, pinned: true };
}

/**
 * A new summary of the head, or, when none can be had and the view must
 * shrink, the head dropped with a notice. Null when there is nothing to take:
 * no safe split past what is already summarized, or the summarizer failed and
 * the view still fits.
 *
 * With a pin, the new summary is made from the old one and the rows since, not
 * from row 0 again: the summarizer's transcript is bounded and drops the
 * oldest rows first, so re-reading a long op from the top forgot its beginning
 * a little more at every pass.
 */
async function summarizeHead(req: SummarizeRequest): Promise<{ messages: CanonicalMessage[]; pinned: boolean } | null> {
  const { rows, status, forced, gate, opId, leftOut } = req;
  const ahead = await headFromAhead(req);
  if (ahead && ahead !== "failed") return ahead;
  const cut = headToSummarize(req);
  if (!cut) return null;
  const { splitIdx } = cut;
  const attempt = !gate.skip && ahead !== "failed";
  const summary = attempt ? await askForSummary(cut.segment, req) : null;
  // The view MUST shrink when the request cannot fit as-is: the provider (or
  // the adapter's own preflight) already refused it, or the estimate is past
  // the critical band.
  const mustFit = forced || status.forceCompact;
  let split = splitIdx;
  // Disabled (LAX_LLM_COMPACTION), timed out, or failed.
  //
  // Short of mustFit, keep the view as it stands — it still fits, and a summary
  // can be tried next turn. At mustFit, keeping it is not "honest", it is fatal:
  // the retry rebuilds the identical view, is refused again, and the op dies
  // after OVERFLOW_RETRY_CAP attempts with the user's work half done. That is
  // how a failing SUMMARIZER killed a coding task (op-outcomes, muse,
  // 2026-09-16). So the head is elided instead — announced, counted, and
  // pointed at the recall tool, which is what separates this from the silent
  // drop the summary path exists to avoid.
  //
  // summarizeOldMessages can't tell us WHY it returned null, so the kill-switch
  // exclusion reads the env at the counting site (same check classify-with-llm.ts
  // makes): disabled-by-switch is intentional, not a failed attempt.
  if (!summary) {
    if (opId && attempt && process.env.LAX_LLM_COMPACTION !== "0") recordBreakerFailure(opId);
    if (!mustFit) return null;
    // With no summary, the kept tail IS the model's memory of this op, so keep
    // as much of it as fits under the compaction band, not the keep tier's
    // handful of messages. That tier is sized for a tail that follows a
    // summary; alone it left muse seeing its last two tool calls each turn, so
    // it re-read the same files every turn until loop detection ended the op
    // (wordy, 2026-09-17). Measured by tokens, the tail also never overflows.
    split = largestFittingSplit(rows, req.model, req.baselineTokens, req.transport, leftOut);
    logger.warn(`summarizer unavailable at ${status.percentage}% of the window — eliding ${split} older messages so the op can continue`);
  }
  const head = rows.slice(0, split);
  const recent = rows.slice(split);
  // The changed files and what the last few hold, frozen with the summary so
  // the block is byte-identical until the next one (changed-files-line.ts).
  const block = summaryBlock(head, recent, summary, changedFilesCarry(opId), req.sessionBacked);
  if (summary && opId) {
    // A summary resets the consecutive-failure count. When the op was tripped
    // this is a probe recovering — surface that once at info. An elision is
    // never pinned: the next turn should try to summarize again.
    recordBreakerSuccess(opId, gate.tripped);
    pinSummary(opId, rows, split, summary, block);
  }
  return { messages: withSummaryBlock(recent, block), pinned: !!summary };
}

/**
 * The earliest safe split whose tail fits in `budget` tokens. After a summary
 * the tail is the model's working memory, and the keep tier's handful of rows
 * left a tool loop seeing its last two or three calls. A budget of 0 leaves the
 * tier's count alone.
 */
function tailBudgetSplit(messages: CanonicalMessage[], params: ChatCompletionMessageParam[], budget: number, leftOut: ReadonlySet<string>): number {
  if (budget <= 0) return messages.length;
  let used = 0;
  let idx = messages.length;
  while (idx > 0) {
    const cost = messageTokens(params[idx - 1]) + pictureTokens([messages[idx - 1]], leftOut);
    if (used + cost > budget) break;
    used += cost;
    idx--;
  }
  while (idx < messages.length && (messages[idx].role === "tool_result" || messages[idx].role === "control")) idx++;
  return wholeCallCut(messages, idx, OP_ROW_PAIRING, "past-results");
}

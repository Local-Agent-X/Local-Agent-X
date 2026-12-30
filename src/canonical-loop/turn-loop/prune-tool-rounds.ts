/**
 * Tool output from older rounds of the SAME op leaves the model's view, in
 * batches — the in-op counterpart of the chat lane's finished-turn prune
 * (context-manager/prune-tool-results.ts), with the same stub.
 *
 * A code task or agent job is one user message and then tool call after tool
 * call; the finished-turn prune never sees a finished turn there, so every file
 * dump stayed in view until the summary at "Compact at" replaced the whole head
 * at once. Here a tool result older than the newest PRUNE_KEEP_TOOL_ROUNDS rounds
 * becomes a one-line stub naming the tool and its size; the file is still on
 * disk and the command can run again. User and assistant rows stay verbatim.
 *
 * The stub boundary is pinned per op and moves only when the view is past the
 * fill line the caller checks (toolRoundPruneAtPercent) AND moving it pays for
 * what it costs (compaction-policy.ts pruneBatchPays): until then nothing is
 * stubbed. A batch changes rows in the middle of the view, so every provider
 * that caches by prefix reads again everything after the first row it
 * changed. A batch that takes out little leaves nearly all of the view to be
 * read again, and a tool loop whose every round reads a few large files made
 * one each round: 260-390k tokens written to cache on four rounds running
 * (2026-12-24). Stubbing only ever moves forward, so every row before the old
 * boundary is byte-identical from one turn to the next and a provider's prefix
 * cache (a local runtime's KV cache) survives up to it.
 * Like the rest of the turn loop's compaction this reshapes only the per-turn
 * view, never op_messages.
 */
import type { CanonicalMessage } from "../contract-types.js";
import { elidedToolResultStub, isElidedToolResult } from "../../harness-text.js";
import { getToolTimeout } from "../../tool-execution/tool-timeout.js";
import { estimateTokens, TOKENS_PER_PICTURE } from "../../context-manager/token-estimation.js";
import {
  PRUNE_KEEP_TOOL_ROUNDS,
  PRUNE_MIN_RESULT_CHARS,
  pruneBatchPays,
} from "../../context-manager/compaction-policy.js";
import { screenshotOf } from "../../tool-registry.js";
import { extractText, extractToolResultText, toolResultImages } from "./content-extract.js";
import { picturesOnRow, pictureTokens } from "./row-pictures.js";

const MAX_TRACKED_OPS = 500;
/** opId → messageId of the first row kept whole. */
const pinnedBoundary = new Map<string, string>();

type ToolCallRef = { id?: unknown; name?: unknown };

function toolCallsOf(m: CanonicalMessage): ToolCallRef[] {
  if (m.role !== "assistant" || !m.content || typeof m.content !== "object") return [];
  const calls = (m.content as { toolCalls?: unknown }).toolCalls;
  return Array.isArray(calls) ? (calls as ToolCallRef[]) : [];
}

/** The result's text as the model sees it, whatever its stored shape; "" for a
 *  row already stubbed. A picture beside it is counted as a picture
 *  (row-pictures.ts), never by its bytes. */
function resultText(content: unknown): string {
  if (!content || typeof content !== "object") return "";
  const text = extractToolResultText(content);
  return isElidedToolResult(text) ? "" : text;
}

/** Index of the first row of the newest PRUNE_KEEP_TOOL_ROUNDS rounds, or -1
 *  when the op has no more rounds than that. */
export function keepBoundary(messages: CanonicalMessage[]): number {
  const roundStarts: number[] = [];
  messages.forEach((m, i) => { if (toolCallsOf(m).length > 0) roundStarts.push(i); });
  return roundStarts.length > PRUNE_KEEP_TOOL_ROUNDS ? roundStarts[roundStarts.length - PRUNE_KEEP_TOOL_ROUNDS] : -1;
}

/** Call id → tool name, for the calls these rows make. */
function toolNames(rows: CanonicalMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const m of rows) for (const c of toolCallsOf(m)) if (typeof c.id === "string") names.set(c.id, typeof c.name === "string" ? c.name : "tool");
  return names;
}

const toolOf = (m: CanonicalMessage, names: Map<string, string>): string =>
  names.get(String((m.content as { toolCallId?: unknown } | null | undefined)?.toolCallId ?? "")) ?? "tool";

/** A screenshot's picture is not the stub's to take: the newest of a screen
 *  can be older than the rounds kept here and still be the one the model works
 *  from (supersede-screenshots.ts says when one goes). Any other picture comes
 *  back by making the call again. */
const picturesTaken = (m: CanonicalMessage, names: Map<string, string>): number => (screenshotOf(toolOf(m, names)) ? 0 : picturesOnRow(m));

function stubbable(m: CanonicalMessage, names: Map<string, string>): boolean {
  return m.role === "tool_result" && (resultText(m.content).length > PRUNE_MIN_RESULT_CHARS || picturesTaken(m, names) > 0);
}

/** The op's screenshots that are not sent, and the old ones a batch takes along. */
export interface PruneScreenshots { leftOut: ReadonlySet<string>; waiting: ReadonlySet<string> }

/** Tokens a batch stubbing rows [from, to) would take out of the view. */
function reclaimable(messages: CanonicalMessage[], from: number, to: number, viewFrom: number, screenshots: PruneScreenshots | undefined): number {
  const names = toolNames(messages);
  const rows = messages.slice(Math.max(0, from), Math.max(0, to)).filter((m) => stubbable(m, names));
  const along = pictureTokens(messages.slice(viewFrom).filter((m) => screenshots?.waiting.has(m.messageId)));
  return rows.reduce((tokens, m) => tokens + estimateTokens(resultText(m.content)) + picturesTaken(m, names) * TOKENS_PER_PICTURE, along);
}

/** What the rows from `from` on cost to send, in the estimate `reclaimable` uses.
 *  `leftOut` names the rows whose picture is not sent. */
function viewTokens(messages: CanonicalMessage[], from: number, leftOut?: ReadonlySet<string>): number {
  const rows = messages.slice(Math.max(0, from));
  let tokens = pictureTokens(rows, leftOut);
  for (const m of rows) {
    if (m.role === "tool_result") { tokens += estimateTokens(resultText(m.content)); continue; }
    const calls = toolCallsOf(m);
    tokens += estimateTokens(extractText(m.content)) + (calls.length > 0 ? estimateTokens(JSON.stringify(calls)) : 0);
  }
  return tokens;
}

function stubRows(messages: CanonicalMessage[], before: number): CanonicalMessage[] {
  const names = toolNames(messages.slice(0, before));
  return messages.map((m, i) => {
    if (i >= before || !stubbable(m, names)) return m;
    const { text: _text, result: _result, images: _images, ...rest } = m.content as Record<string, unknown>;
    const name = toolOf(m, names);
    const stub = elidedToolResultStub(name, resultText(m.content).length, getToolTimeout(name) === 0);
    const kept = screenshotOf(name) ? toolResultImages(m.content) : [];
    return { ...m, content: { ...rest, result: kept.length > 0 ? { text: stub, images: kept } : stub } };
  });
}

function pin(opId: string, messageId: string): void {
  pinnedBoundary.delete(opId);
  pinnedBoundary.set(opId, messageId);
  if (pinnedBoundary.size > MAX_TRACKED_OPS) pinnedBoundary.delete(pinnedBoundary.keys().next().value as string);
}

/**
 * The view with older rounds' tool output stubbed. `changed` is true whenever a
 * row was stubbed, so the caller records the view as reshaped. Without an opId
 * (direct callers, tests) the boundary is recomputed from the view alone.
 *
 * `frontierMessageId` is the last stubbed row: every row up to it stays
 * byte-identical until the next batch moves the boundary, which leaves those
 * rows alone. A provider whose cache is keyed by explicit breakpoints
 * (Anthropic: the last stable row only) rewrote the whole history on every
 * batch, 19-28% of two chats' cache writes (2026-11-01); a breakpoint here
 * lets the next batch read everything before it back.
 */
export function pruneToolRounds(
  messages: CanonicalMessage[],
  opId?: string,
  // Whether the view, with the boundary where it is now, is full enough for a
  // new batch (compactHistory: past toolRoundPruneAtPercent of the window). A
  // boundary already pinned is applied either way, so the cached prefix holds.
  fullEnough: (view: CanonicalMessage[]) => boolean = () => true,
  // Index of the first row still in the view: the rows before it are covered
  // by the op's summary (compact-summary-cache.ts), so stubbing them takes
  // nothing out and they are no part of what a batch leaves to be read again.
  viewFrom = 0,
  screenshots?: PruneScreenshots,
): { messages: CanonicalMessage[]; changed: boolean; frontierMessageId?: string; batchTaken: boolean } {
  const pinnedId = opId ? pinnedBoundary.get(opId) : undefined;
  const pinnedAt = pinnedId ? messages.findIndex((m) => m.messageId === pinnedId) : -1;
  const target = keepBoundary(messages);
  let boundary = pinnedAt;
  let batchTaken = false;
  if (target > Math.max(pinnedAt, 0)) {
    const reclaim = reclaimable(messages, Math.max(pinnedAt, viewFrom), target, viewFrom, screenshots);
    const current = pinnedAt > 0 ? stubRows(messages, pinnedAt) : messages;
    if (pruneBatchPays(reclaim, viewTokens(current, viewFrom, screenshots?.leftOut)) && fullEnough(current)) {
      boundary = target;
      batchTaken = true;
      if (opId) pin(opId, messages[target].messageId);
    }
  }
  if (boundary <= 0) return { messages, changed: false, batchTaken };
  const out = stubRows(messages, boundary);
  return { messages: out, changed: out.some((m, i) => m !== messages[i]), frontierMessageId: out[boundary - 1].messageId, batchTaken };
}

/** The row an op's stubbing stops at, when it has one: part of the view's
 *  shape (compact-history.ts viewShape). */
export function prunedBoundaryId(opId: string): string | undefined {
  return pinnedBoundary.get(opId);
}

/** Test-only: forget every pinned boundary. */
export function _resetPrunedBoundaries(): void {
  pinnedBoundary.clear();
}

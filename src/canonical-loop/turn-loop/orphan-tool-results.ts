/**
 * Commit-seam invariant: every tool call on a committed assistant row has a
 * tool_result row behind it.
 *
 * turn-loop.ts skips dispatch when an afterModelCall middleware aborts the
 * turn or nudges with `skipToolDispatch` (loop-detection's mutation-repeat
 * pivot does the latter, and empties the live toolCalls list on its way out —
 * middlewares/loop-detection.ts). The finalized assistant row still carries
 * the calls on `content.toolCalls`, so decide-outcome used to commit an
 * assistant row whose calls had no results. Every provider then choked on the
 * replay in its own way: Anthropic 400 (tool_use without tool_result), Codex
 * 400 ("No tool output found for function call"), legacy chat silently
 * dropped the call (providers/sanitize.ts). One defect, three behaviors —
 * repaired here at the producer so every adapter sees a well-formed
 * transcript. The codex wire keeps its own belt (codex-message-convert.ts
 * MISSING_TOOL_OUTPUT) for transcripts cut mid-call; both share ONE constant
 * — codex-message-convert.ts owns the string and this file re-exports it
 * (orphan-tool-results.test.ts still pins the equality).
 *
 * The row asserts no cause unless the cause is certain (skippedCallText).
 * Dispatch was skipped before any call started on the loop-detection path,
 * but the invariant is general — a call may have run — so the default text
 * tells the model to check state before repeating a side-effecting action.
 * The envelope has no "skipped" flavor (src/types.ts
 * ToolResultStatus: ok|error|blocked|declined|timeout|running), so the row
 * carries the failure state `error` and names its provenance in
 * `synthesized` (code `dispatch_skipped` + the middleware), never in the text.
 *
 * Deliberately NOT mirrored into toolCallSummary: that ledger records what was
 * DISPATCHED — the middleware tallies (middlewares/host.ts), the action ledger
 * and the committing-work proofs (agent-runner/run.ts) all read it — and a
 * skipped call was not. Nor into decide-outcome's `toolMessages`, which
 * collectToolFailures pairs with toolCallSummary BY INDEX.
 */
import type { CommitTurnMessage } from "../checkpoint.js";
import type { MiddlewareDirective } from "./types.js";
import { createLogger } from "../../logger.js";
import { MISSING_TOOL_OUTPUT } from "../../codex-message-convert.js";
import { KEEP_USER_POSTED, WORDS_FIRST_WITHHELD } from "../middlewares/keep-user-posted.js";

const logger = createLogger("canonical-loop.turn-loop.orphan-tool-results");

/** Exact text the model sees for a call whose result was never recorded.
 *  Single source: codex-message-convert.ts owns the string; importing it here
 *  is legal (the interface seal constrains imports INTO canonical-loop
 *  internals, not outward ones, and adapters/codex-transport.ts already
 *  imports that module). Re-exported under the producer-side name. */
export const MISSING_TOOL_RESULT_TEXT = MISSING_TOOL_OUTPUT;

export const DISPATCH_SKIPPED_CODE = "dispatch_skipped";

/**
 * The one skip whose cause is certain: the loop guard held the call back as a
 * stale repeat before it started (middlewares/loop-detection.ts), under one
 * of these two directive reasons. Saying "it may or may not have run" there
 * sent a worker to re-check and re-send work that was already done, and the
 * re-send was held back again (Shop Helper, 2026-11-28).
 */
export const REPEAT_WITHHELD_TEXT =
  "[Not run: this exact call (same tool, same arguments) had already succeeded earlier in this run and nothing has changed since, " +
  "so the loop guard held it back. Its earlier result stands. Do not send it again; if you need a different outcome, change what you send.]";
const REPEAT_WITHHELD_BY: ReadonlySet<string> = new Set(["strategy-pivot", "repeat-withheld"]);

/**
 * The other skip whose cause is certain: keep-user-posted held a step's calls
 * back before any of them started (middlewares/keep-user-posted.ts, under
 * WORDS_FIRST_WITHHELD). "It may or may not have run" there had the model go
 * and check for six files it had just been stopped from writing (2026-12-21).
 */
export const WORDS_FIRST_WITHHELD_TEXT =
  "[Not run: this call was held back before it started, because the user was still waiting for a word from you. Nothing was changed. " +
  "Write the user their update, then make this call again in the same reply if it is still needed.]";

/** What a call whose dispatch was skipped is told: the cause where it is
 *  certain, else that no result was recorded. */
function skippedCallText(skippedBy: SkippedDispatchSource | null): string {
  if (skippedBy?.firedBy === "loop-detection" && REPEAT_WITHHELD_BY.has(skippedBy.reason)) return REPEAT_WITHHELD_TEXT;
  if (skippedBy?.firedBy === KEEP_USER_POSTED && skippedBy.reason === WORDS_FIRST_WITHHELD) return WORDS_FIRST_WITHHELD_TEXT;
  return MISSING_TOOL_RESULT_TEXT;
}

export interface SynthesizedToolResultContent {
  toolCallId: string;
  result: string;
  status: "error";
  synthesized: {
    code: typeof DISPATCH_SKIPPED_CODE;
    /** Middleware whose directive skipped dispatch (`firedBy`), or "unknown". */
    middleware: string;
    /** That directive's reason (e.g. "strategy-pivot"), when one fired. */
    reason?: string;
  };
}

/** The sticky directive that skipped dispatch — `firedBy` + `reason` are all
 *  three MiddlewareDirective kinds carry (turn-loop/types.ts). */
export interface SkippedDispatchSource {
  firedBy: string;
  reason: string;
}

/**
 * Append one synthesized tool_result row per tool call on an assistant row in
 * `messages` that no tool_result row in `messages` answers. Mutates in place
 * (same contract as applyTerminalEpilogue) and returns the number appended.
 * Call BEFORE any epilogue / answer rows are appended: the rows land at the
 * end, which is "immediately after the tool batch" only while the batch is
 * last. A fully answered turn is untouched — no allocation, no reorder.
 */
export function appendMissingToolResults(
  messages: CommitTurnMessage[],
  skippedBy: SkippedDispatchSource | null,
): number {
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role !== "tool_result") continue;
    const id = (m.content as { toolCallId?: unknown } | null | undefined)?.toolCallId;
    if (typeof id === "string") answered.add(id);
  }
  const missing: Array<{ id: string; name: string }> = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const call of toolCallsOf(m.content)) {
      if (answered.has(call.id)) continue;
      answered.add(call.id); // one row per id, even if a row repeats it
      missing.push(call);
    }
  }
  const middleware = skippedBy?.firedBy ?? "unknown";
  for (const call of missing) {
    logger.info(
      `[canonical-loop] synthesized tool_result for ${call.name} (${call.id}): dispatch skipped by ${middleware}`,
    );
    const content: SynthesizedToolResultContent = {
      toolCallId: call.id,
      result: skippedCallText(skippedBy),
      status: "error",
      synthesized: {
        code: DISPATCH_SKIPPED_CODE,
        middleware,
        ...(skippedBy ? { reason: skippedBy.reason } : {}),
      },
    };
    messages.push({ role: "tool_result", content });
  }
  return missing.length;
}

/**
 * decide-outcome's whole step at this seam: answer every unanswered call, and
 * say whether the model's step called tools that a guard's note then held
 * back (loop-detection's repeat pivot, keep-user-posted). The guard empties
 * the live `toolCalls` list on its way out, so the rows synthesized here are
 * the only trace that the step called anything. Without this answer every
 * "no tool call" reading downstream takes the step for one that ended with
 * nothing: a model whose six file writes had just been held back was told its
 * turn "ended after thinking, with no answer and no tool call" (2026-12-21),
 * and a step carrying a few words would have ended the turn on them. The
 * guard's own note is what the next step answers.
 */
export function answerSkippedCalls(messages: CommitTurnMessage[], directive: MiddlewareDirective | null): boolean {
  const unanswered = appendMissingToolResults(messages, directive);
  return unanswered > 0 && directive?.kind === "nudge" && directive.skipToolDispatch === true;
}

/**
 * The other direction of the same invariant, enforced where history is READ:
 * a tool_result row whose call is not on any assistant row before it is
 * dropped, so no adapter ever sends one.
 *
 * appendMissingToolResults above repairs a call with no result at the commit
 * seam. A RESULT with no call can still reach the transcript from any path
 * that loses an assistant row after its tools ran — a turn killed mid-loop
 * by a 429 is the observed one (2026-09-21, a user's chat: "messages.0 …
 * unexpected tool_use_id … Each tool_result block must have a corresponding
 * tool_use", 400 on every turn thereafter). Because history is replayed in
 * full each turn, that row poisons the session permanently; the user's only
 * exit is a new chat. Dropping it here, once, for every adapter, is the
 * class fix; the origins are repaired separately as they are found.
 *
 * Only a result whose call appears EARLIER counts as paired — the Messages
 * API requires that order, and a result before its call is as broken as
 * one with no call at all.
 */
export function dropStrandedToolResults<T extends { role: string; content: unknown }>(messages: T[]): T[] {
  const called = new Set<string>();
  let dropped = 0;
  const kept = messages.filter((m) => {
    if (m.role === "assistant") {
      for (const call of toolCallsOf(m.content)) called.add(call.id);
      return true;
    }
    if (m.role !== "tool_result") return true;
    const id = (m.content as { toolCallId?: unknown } | null | undefined)?.toolCallId;
    if (typeof id === "string" && called.has(id)) return true;
    dropped++;
    logger.warn(`[canonical-loop] dropped a stranded tool_result (${typeof id === "string" ? id : "no toolCallId"}): no assistant tool call precedes it`);
    return false;
  });
  return dropped === 0 ? messages : kept;
}

// Assistant rows finalize tool calls as `content.toolCalls: [{ id, name,
// arguments }]` (anthropic.ts / codex.ts / openai-compat.ts message_finalized;
// canonical-to-transport.ts and step-effort.ts read the identical shape). The
// id is what pairs a result to its call, so an entry without one is skipped;
// the name only labels the log line.
function toolCallsOf(content: unknown): Array<{ id: string; name: string }> {
  const out: Array<{ id: string; name: string }> = [];
  if (!content || typeof content !== "object") return out;
  const tc = (content as { toolCalls?: unknown }).toolCalls;
  if (!Array.isArray(tc)) return out;
  for (const t of tc) {
    if (!t || typeof t !== "object") continue;
    const { id, name } = t as { id?: unknown; name?: unknown };
    if (typeof id !== "string" || !id) continue;
    out.push({ id, name: typeof name === "string" && name ? name : "unknown" });
  }
  return out;
}

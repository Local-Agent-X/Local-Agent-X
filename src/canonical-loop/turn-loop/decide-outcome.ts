/**
 * Post-dispatch outcome decision for one driveTurn (PRD §5 / §15).
 *
 * Given everything observed this turn — finalized messages, tool messages,
 * tool summary, tool calls, the assistant's user-facing text, the adapter's
 * terminal reason/error, and the sticky middleware directive — this computes
 * the turn's terminal reason and assembles the ordered commit-message list,
 * performing the retract / failure-nudge / continuation-guard / render-verify
 * side effects in the same order the orchestrator did inline.
 *
 * Pure structural lift out of the orchestrator: control flow, ordering, and
 * termination semantics are unchanged. Lives behind the ../turn-loop.ts barrel.
 *
 * This file owns EVERY termination decision; the sub-decisions it hands off
 * live beside it (the completion-gate chain, the continuation guard, the
 * empty / cut-off / ask-user terminals, the terminal epilogue).
 */
import type { CanonicalMessage, ToolCall } from "../contract-types.js";
import type { CommitTurnMessage } from "../checkpoint.js";
import type { ToolCallSummary } from "../types.js";
import { publishStreamChunk } from "../event-emitter.js";
import type { Op } from "../../ops/types.js";

import type { MiddlewareDirective } from "./types.js";
import { appendNudgeAsUserMessage } from "./nudges.js";
import { collectToolFailures, nudgeForFailures, resolveTerminatingMutation } from "./tool-failure-summary.js";
import { isSilentToolCall, stepClosedTurn } from "./silent-tool-check.js";
import { appendQuestionAsAnswer, collectAskedQuestions } from "./ask-user-terminal.js";
import { applyTerminalEpilogue } from "./terminal-epilogue.js";
import { runCompletionGates } from "./decide-outcome-run-gates.js";
import { continuationVetoedTerminal } from "./continuation-guard.js";
import type { GuardFire } from "./guard-fire.js";
import { announcedOnlyOutcome, appendEmptyTurnTerminal, appendHonestTerminal, evaluateEmptyInteractiveTurn } from "./empty-turn-termination.js";
import { answerSkippedCalls } from "./orphan-tool-results.js";
import { evaluateCutOffTurn, trimCutOffText, unusableTurnTerminal } from "./cut-off-turn.js";
import { evaluateMalformedToolCall } from "./malformed-tool-call.js";
import { createLogger } from "../../logger.js";
import { recordP1Outcome } from "./p1-metrics.js";
import { narrationPromisesFollowup } from "./p1-followup-detector.js";

const logger = createLogger("canonical-loop.turn-loop.decide-outcome");

export interface DecideOutcomeInput {
  op: Op;
  turnIdx: number;
  middlewareDirective: MiddlewareDirective | null;
  finalized: CanonicalMessage[];
  toolMessages: CommitTurnMessage[];
  toolSummary: ToolCallSummary[];
  toolCalls: ToolCall[];
  /** Out-of-band (CLI/MCP) tool names observed THIS turn — folded into op categorization alongside prior turns' OpTurnRow.observedTools. */
  observedTools: string[];
  assistantText: string;
  /** The part of it said after the last tool that ran inside the call; absent when none did (closing-words.ts). */
  closingText?: string;
  adapterTerminalReason: "done" | "error" | null;
  /** The provider's raw stop reason for this turn, when it carried one — named
   *  in the honest terminal of a turn that produced nothing. */
  providerStop?: string;
  /**
   * The model's REAL stop signal: true when the provider reported an
   * end-of-turn (Anthropic end_turn, OpenAI stop) for this turn. Distinct
   * from the shape heuristics below — when true we trust it directly. False
   * means either "model wants more" (tool_use) OR "no signal on this path",
   * both of which fall back to shape inference. Derived from
   * TurnResult.modelStop in turn-loop. See adapters/model-stop.ts.
   */
  modelSignaledDone: boolean;
  /**
   * The model's EXPLICIT continue signal: true when the provider reported a
   * tool_use / tool_calls end-of-turn (modelStop === "continue") — the model
   * paused FOR a tool result and wants another turn. Distinct from "no signal
   * on this path" (modelStop undefined), which still falls back to the shape
   * heuristics. When true, a committed mutation must NOT terminate the turn:
   * honoring tool_use is what stops a multi-step build from ending after every
   * single file write (the P-1 nudge-per-step failure, observed on BOTH grok
   * and Anthropic). See adapters/model-stop.ts.
   */
  modelWantsToContinue: boolean;
  /**
   * True when the model streamed reasoning / chain-of-thought this turn
   * (heartbeat or reasoning_chunk reports). Reasoning is bus-only — never
   * persisted into a finalized message — so `finalized`/`assistantText` carry
   * no trace of it, and the interactive empty-turn terminator below needs the
   * signal explicitly to tell a genuinely-empty turn (nothing produced, spins
   * to maxTurns) from a reasoning-only turn (the model "thought" and stopped),
   * which must NOT be terminated. Threaded from model-call.ts (`sawReasoning`).
   */
  hasReasoning: boolean;
  adapterError: { code: string; message: string } | null;
}

export interface DecideOutcomeResult {
  terminalReason: "done" | "error" | null;
  allMessages: CommitTurnMessage[];
  terminalOutcome: import("../../tool-tracker.js").OpOutcome | null;
  /** Guard fires earned by effects this function actually applied — the gate
   *  honest terminal and the epilogue's verified-clean confirmation, each
   *  contributed at its own append. Every one describes a message in
   *  `allMessages`, which exists nowhere until commitTurn, so driveTurn banks
   *  them AFTER the commit rather than here (guard-fire.ts bankEarnedFires). */
  earnedFires: GuardFire[];
}

function replaceAssistantText(messages: CommitTurnMessage[], text: string): CommitTurnMessage[] {
  return messages.map(m => {
    if (m.role !== "assistant") return m;
    const content = m.content;
    if (content && typeof content === "object" && !Array.isArray(content)) {
      return { ...m, content: { ...(content as Record<string, unknown>), text } };
    }
    return { ...m, content: { text } };
  });
}

/**
 * The turns that produced nothing usable, each re-driven with its own nudge:
 *  - a reply the output limit cut off, or one that degenerated until the
 *    stream was stopped (cut-off-turn.ts), is re-driven to act, or ends
 *    honestly once the re-drives are spent; either way only its tail, or a
 *    marker, goes into history (the caller trims it when `cutOff` is set);
 *  - a tool call the runtime could not parse ran nothing (malformed-tool-call.ts).
 * `redriven` re-opens the turn.
 */
function redriveUnusableTurn(
  in_: DecideOutcomeInput,
  terminalReason: "done" | "error" | null,
  middlewareAborted: boolean,
  middlewareSuspended: boolean,
): { cutOff: "redrive" | "exhausted" | null; redriven: boolean } {
  const { op, turnIdx, toolCalls, adapterError } = in_;
  const cutOff = evaluateCutOffTurn({ op, turnIdx, providerStop: in_.providerStop, toolCalls,
    terminalReason, middlewareAborted, middlewareSuspended });
  const malformed = evaluateMalformedToolCall({ op, turnIdx, adapterError, toolCalls,
    middlewareAborted, middlewareSuspended });
  return { cutOff, redriven: cutOff === "redrive" || malformed === "redrive" };
}

/**
 * Record what became of a turn only the mutation shortcut could terminate,
 * tagging the actual outcome: `terminated` = the op ended here and
 * a promised post-mutation follow-up (if any) was cut off; `reopened-by-gate`
 * = a completion gate (build-verify etc.) drove another turn anyway, so no
 * follow-up was lost. Grep `[p1-mutation-wrapup]` in the server log; the ratio
 * of terminated:reopened sizes the surgical fix before we ship it.
 */
function recordMutationWrapup(
  opId: string,
  turnIdx: number,
  terminalReason: "done" | "error" | null,
  assistantText: string,
): void {
  const outcome = terminalReason === "done" ? "terminated" : "reopened-by-gate";
  // Split the `terminated` count by whether the narration actually promised a
  // post-mutation step — that subset is the real harm the surgical fix would
  // recover. Only meaningful when we terminated (a gate re-open lost nothing).
  const promisedFollowup =
    outcome === "terminated" && narrationPromisesFollowup(assistantText);
  logger.info(
    `[p1-mutation-wrapup] op=${opId} turn=${turnIdx} outcome=${outcome} promisedFollowup=${promisedFollowup}`,
  );
  // Durable aggregate (~/.lax/p1-metrics.json) — the log clears on restart.
  recordP1Outcome(outcome, promisedFollowup);
}

/**
 * Decide the turn's terminal reason + assemble its commit-message list.
 * Async because the render-verify gate may await the preview iframe.
 */
export async function decideTurnOutcome(in_: DecideOutcomeInput): Promise<DecideOutcomeResult> {
  const {
    op, turnIdx, middlewareDirective,
    finalized, toolMessages, toolSummary, toolCalls, observedTools,
    assistantText, adapterTerminalReason, modelSignaledDone, modelWantsToContinue, hasReasoning, adapterError,
  } = in_;

  let allMessages: CommitTurnMessage[] = [];
  for (const m of finalized) {
    allMessages.push({ messageId: m.messageId, role: m.role, content: m.content });
  }
  for (const tm of toolMessages) allMessages.push(tm);
  // A skipped dispatch must not commit calls with no results, and a step whose
  // calls a guard's note held back is not a step with no tool call, whatever
  // the emptied `toolCalls` says below — orphan-tool-results.ts.
  const callsWithheld = answerSkippedCalls(allMessages, middlewareDirective);

  // A middleware abort forces the turn to terminal=error so the worker
  // breaks the drive loop.
  const middlewareAborted = middlewareDirective?.kind === "abort";
  const middlewareSuspended = middlewareDirective?.kind === "suspend";
  // An adapter's "done" on an interactive turn with no text and no tool call
  // is an inference from shape, not the model's decision (the HTTP adapters
  // say "done" whenever nothing is outstanding). Taken at face value it
  // skipped the empty-turn terminator below, and the user saw a thinking
  // step and then nothing (2026-09-28). The terminator owns that decision.
  const doneOnNothing =
    adapterTerminalReason === "done" && !adapterError && op.lane === "interactive" &&
    assistantText.trim().length === 0 && toolCalls.length === 0;
  let terminalReason: "done" | "error" | null = middlewareAborted
    ? "error"
    : middlewareSuspended || doneOnNothing
      ? null
      : (adapterTerminalReason ?? (adapterError ? "error" : null));

  const { cutOff, redriven } = redriveUnusableTurn(in_, terminalReason, middlewareAborted, middlewareSuspended);
  if (cutOff) allMessages = replaceAssistantText(allMessages, trimCutOffText(assistantText, in_.providerStop));
  // Spent re-drives end the turn with the honest terminal appended below; left
  // null here, an empty one fell through to the reasoning-only nudge instead.
  terminalReason = redriven ? null : cutOff === "exhausted" ? "done" : terminalReason;

  // Two questions, two fields (tool-failure-summary.ts) — see mutationCommitted.
  const failureSummary = collectToolFailures(toolMessages, toolSummary);

  // Turn-completion decision. terminalReason is still null here only for a
  // tool turn (the adapter returns terminalReason=undefined when tool calls
  // are outstanding and lets the loop decide whether to drive a wrap-up).
  //
  // PRIMARY signal — `modelSignaledDone`: the model's REAL stop_reason said
  // end_turn / stop. This is authoritative: the model declared the turn
  // finished, so feeding the tool result back for another pass would only
  // produce a redundant wrap-up paragraph. It's the genuine disambiguator the
  // shape heuristics can't see — a model that paused FOR a tool result emits
  // tool_use (→ modelSignaledDone=false), so trusting end_turn here can't drop
  // a result the model was waiting on. The tool still dispatched and committed
  // this turn (dispatch is independent of this decision); we just don't loop.
  //
  // FALLBACK — the shape heuristics, for paths/turns that DON'T surface a stop
  // reason (modelSignaledDone=false). Each is a proxy for "the model doesn't
  // need a wrap-up":
  //   - allSilent: every tool was visible-without-narration (memory writes,
  //     browser nav/clicks) — the activity row is the receipt.
  //   - noTools: a tool-less informational turn — nothing for a next turn to
  //     react to.
  //   - mutationCommitted: the model wrote/edited on disk AND narrated it — a
  //     wrap-up would be a recovery monologue the user already saw. Reads the
  //     TERMINATION field: the agent's own task ledger must never end the op.
  // Mixed non-silent turns with no stop signal (e.g. bash/web_fetch that
  // returns data) still drive a wrap-up so the data gets surfaced.
  //
  // All gated on non-empty assistant text: a turn that emitted only a tool
  // call (no narration) has nothing to terminate ON, and a prompt-inject CLI
  // turn that emits a JSON-only tool call ends with end_turn but empty text —
  // this guard keeps that case on the wrap-up path so its result feeds back.
  // The ONE exception is the ask_user terminator below, which is deliberately
  // NOT part of this condition: there the question itself is the thing the turn
  // terminates on, so a model that emitted only the tool call still has an
  // answer to end with. The bypass lives in its own branch and must never be
  // lifted into this shared condition.
  const allSilent = toolCalls.length > 0 && toolCalls.every(isSilentToolCall);
  const hasSilentBrowser = allSilent && toolCalls.some(call => call.tool === "browser");
  const noTools = toolCalls.length === 0 && !callsWithheld;
  // QUESTION B (`hadTerminatingMutation`), never A — and BOUNDED there: after
  // MAX_BOOKKEEPING_DEFERRALS consecutive bookkeeping-only turns, B falls back
  // to A. worker.ts caps nothing on autonomous lanes; the bound lives here.
  const mutationCommitted = resolveTerminatingMutation(op.id, failureSummary);
  // Browser actions are only no-signal fallback terminators. `tool_use` /
  // `tool_calls` means the model wants their result, so ending here cuts off
  // multi-step work after navigate/click/scroll. Other silent tools are truly
  // fire-and-forget: voice_visual must not trigger duplicate speech, and
  // memory writes need no follow-up turn even if a weak provider says continue.
  const silentTerminates = allSilent && !(hasSilentBrowser && modelWantsToContinue);
  // P-1 FIX — honor the model's explicit continue signal. When the model
  // emitted a tool_use / tool_calls (modelWantsToContinue), it is asking for
  // another turn; a mutation that committed this turn must NOT terminate the op,
  // or a multi-step build ends after every single file write and the user has
  // to nudge it forward each step. This was the reported failure on BOTH grok
  // (finish_reason=tool_calls) and Anthropic (tool_use). A committed mutation
  // only stands in as a terminator when there is NO continue signal (modelStop
  // undefined) — the original "avoid a redundant post-mutation wrap-up" fallback
  // for adapter paths that surface no stop reason. When the model genuinely
  // ended, modelSignaledDone already terminates, so this never over-runs.
  const mutationTerminates = mutationCommitted && !modelWantsToContinue;
  // P-1 measurement (behavior-neutral). With the fix above, this now flags only
  // the residual fallback case: a committed mutation terminated the turn with NO
  // continue signal AND no other terminator. Kept as a regression watch (the
  // durable sink still splits it by whether a follow-up was promised).
  const mutationWasSoleDecider =
    terminalReason === null &&
    !middlewareAborted &&
    !middlewareSuspended &&
    assistantText.trim().length > 0 &&
    mutationTerminates && !modelSignaledDone && !allSilent && !noTools;
  // A turn that only ANNOUNCED an action ("Let me search the workspace for
  // it.") would terminate here as a tool-less informational turn, leaving the
  // user with a promise and no work. Asked BEFORE the gate because a terminal
  // decision is never taken back; it queues one nudge per op and fires only
  // when the op has dispatched nothing at all. A re-drive also takes back the
  // adapter's "done" (empty-turn-termination.ts announcedOnlyOutcome).
  const announced = announcedOnlyOutcome({ op, turnIdx, assistantText: in_.closingText ?? assistantText, toolCalls, observedTools, terminalReason,
    middlewareBlocked: middlewareAborted || middlewareSuspended || callsWithheld, adapterErrored: !!adapterError });
  terminalReason = announced.terminalReason;
  if (
    terminalReason === null &&
    !middlewareAborted &&
    !middlewareSuspended &&
    !announced.redrive && !redriven &&
    (modelSignaledDone || silentTerminates || noTools || mutationTerminates) &&
    assistantText.trim().length > 0
  ) {
    terminalReason = "done";
  }

  // INTERACTIVE FULLY-EMPTY-TURN TERMINATOR. Delegated to empty-turn-
  // termination.ts — decide-outcome keeps the terminal decision, threading the
  // current terminalReason in and taking the (possibly updated) reason back out.
  // A fully-empty interactive turn the main gate left null gets ONE bounded silent
  // re-drive, then an honest terminal whose MESSAGE is deferred to after the
  // continuation guard + gate chain settle so a re-opened turn never shows it.
  // A cut-off or malformed-call re-drive already queued its nudge; the
  // empty-turn one would be a second.
  const emptyEval = redriven ? { terminalReason, emptyInteractiveTerminal: null } : evaluateEmptyInteractiveTurn({
    op, turnIdx, assistantText, toolCalls, callsWithheld, hasReasoning,
    terminalReason, middlewareAborted, middlewareSuspended, modelSignaledDone,
    providerStop: in_.providerStop,
  });
  terminalReason = emptyEval.terminalReason;
  const emptyInteractiveTerminal = emptyEval.emptyInteractiveTerminal;

  // ASK-USER TERMINATOR. Every heuristic above asks "did the model FINISH?" —
  // none of them can see "the model is BLOCKED on the user". An ask_user call is
  // not silent, is not tool-less, commits no mutation, and the provider reports
  // tool_use, so the turn drove on and the agent answered its own question by
  // guessing (the live "production Clover token, or sandbox first?" run). This
  // is the one terminator keyed on a tool having SUCCEEDED rather than on the
  // model having stopped, and the one that skips the non-empty-assistant-text
  // gate — see the comment block above.
  //
  // Ordered AFTER the block above and guarded on terminalReason===null so it can
  // only ever turn a would-be CONTINUE into a done: an adapter error, a
  // middleware abort ("error") and a middleware suspend (null, the op is parked)
  // all win over a question, exactly as they win over every other terminator.
  const askedQuestions = collectAskedQuestions(toolCalls, toolSummary);
  if (
    // A step that closed the turn (wrap_up) ends it too, but is no question:
    // the completion gates below still run for it.
    (askedQuestions.length > 0 || stepClosedTurn(toolCalls, toolSummary)) &&
    terminalReason === null &&
    !middlewareAborted &&
    !middlewareSuspended
  ) {
    terminalReason = "done";
  }

  // Active gaslighting-prevention: when tools returned non-ok statuses this
  // turn AND no successful mutation landed, inject a nudge into turn+1 telling
  // the model to acknowledge or fix. Mixed turns (failures + one successful
  // mutation) are NOT gaslighting — the model iterated and changed something on
  // disk. The retry is bounded by the continuation guard below re-opening ONE
  // turn — NOT by a worker turn cap (see tool-failure-summary.ts LOOP SAFETY).
  const failureNudged = !middlewareAborted && !middlewareSuspended
    && nudgeForFailures(op.id, turnIdx, failureSummary, terminalReason === "done");

  // Fires earned by an effect that actually landed on this turn. Returned, not
  // emitted: everything appended below is in-memory until commitTurn, and
  // driveTurn's cancel bail sits between here and it. after-commit.ts banks these
  // once the turn is durable (guard-fire.ts bankEarnedFires). Declared ahead of
  // the continuation guard because that guard's silent branch earns one too.
  const earnedFires: GuardFire[] = [];

  // Unified continuation guard (continuation-guard.ts): the worker is going to
  // keep looping past this turn, so commitTurn must not end the op — the second
  // succeeded → succeeded transition is illegal. It also earns the `reopen`
  // fire for the one of its three branches that acts without speaking.
  if (terminalReason === "done"
    && continuationVetoedTerminal(op, middlewareDirective, failureNudged, earnedFires)) {
    terminalReason = null;
  }

  // Completion-gate chain (decide-outcome-run-gates.ts): once the turn is
  // provisionally "done", walk the single ordered gate table; each gate runs
  // ONLY while still "done" and may re-open the turn. A turn that ends on a
  // QUESTION skips the chain entirely — the missing input is the user's answer,
  // so one more turn could only guess. Ordering, short-circuit and the
  // question exemption are documented in the runner.
  const endsOnQuestion = askedQuestions.length > 0 && terminalReason === "done";
  const gates = await runCompletionGates({ op, turnIdx, toolCalls, assistantText, toolSummary }, terminalReason, endsOnQuestion, earnedFires);
  terminalReason = gates.terminalReason;
  const { buildVerifyConfirmation, honestTerminal } = gates;

  // P-1 measurement sink (behavior-neutral — nothing above or below reads this).
  // Emit only when the mutation shortcut was the sole reason this turn could
  // terminate.
  if (mutationWasSoleDecider) recordMutationWrapup(op.id, turnIdx, terminalReason, assistantText);

  // Make the question the visible answer. Runs only once the terminal has
  // SETTLED (past the continuation guard and the gate chain), so a turn that got
  // re-opened — a queued nudge, a mid-turn user inject — never shows the user a
  // question the agent is about to talk past. Before the epilogue, so its
  // loud-partial / ground-truth notes still get the last word.
  if (endsOnQuestion) {
    appendQuestionAsAnswer(op.id, turnIdx, assistantText, askedQuestions, allMessages);
  }

  // Honest terminal for a fully-empty interactive turn — deferred here, past the
  // continuation guard and gate chain, and re-checked against terminalReason so a
  // turn that got re-opened (a queued nudge, a mid-turn user inject) is silently
  // re-driven instead of committing a stale "I appear to be blocked". Before the
  // epilogue, matching appendQuestionAsAnswer's placement.
  if (emptyInteractiveTerminal && terminalReason === "done") {
    appendEmptyTurnTerminal(op.id, turnIdx, allMessages, emptyInteractiveTerminal.signaledDone, emptyInteractiveTerminal.stopReason);
  }
  // A gate's honest terminal (unresolved-tool-intent's second fire) — same
  // deferral and same re-check: a later gate's reopen discards it. The append
  // and the fire it earns are ONE statement, so no future edit can record a
  // terminal that was never written.
  if (honestTerminal && terminalReason === "done") {
    appendHonestTerminal(op.id, turnIdx, allMessages, honestTerminal.text, "gate-terminal");
    earnedFires.push(honestTerminal.fire);
  }
  if (cutOff === "exhausted" && terminalReason === "done") {
    appendHonestTerminal(op.id, turnIdx, allMessages, unusableTurnTerminal(in_.providerStop), "cut-off");
  }

  // Terminal epilogue (terminal-epilogue.ts): loud-partial warning,
  // reconcile-on-green confirmation, ground-truth sizes note, and the
  // clean/partial/aborted outcome record. Appends to allMessages in place.
  const terminalOutcome = applyTerminalEpilogue(
    { op, turnIdx, terminalReason, assistantText, buildVerifyConfirmation, toolCalls, observedTools },
    allMessages,
    earnedFires,
  );

  return { terminalReason, allMessages, terminalOutcome, earnedFires };
}

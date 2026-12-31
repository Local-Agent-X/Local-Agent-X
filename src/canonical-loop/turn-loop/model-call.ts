/**
 * The turn's model call: one `adapter.runTurn`, with the idle watchdog armed
 * around it, its report stream folded into a `ModelCall`, and the two ways a
 * call can end the turn on the spot (a thrown error, a reported error the
 * recovery turns into a retry).
 *
 * Owns: forwarding stream / reasoning / redact chunks to the ephemeral bus,
 * collecting finalized messages, requested tool calls and out-of-band observed
 * tools, the `error` event for a reported adapter error, the stall abort, the
 * model-time measurement, and what the call tells decideTurnOutcome
 * (`modelCallSignals`).
 *
 * Does not own: the recovery policies themselves (provider-recovery-ladder.ts,
 * adapter-throw-recovery.ts, reported-adapter-recovery.ts), the watchdog timer (idle-watchdog.ts), turn
 * input assembly (build-input.ts), or anything after the call returns —
 * middleware phases, tool dispatch and commit stay with the conductor
 * (../turn-loop.ts). The adapter never writes; it only reports.
 */
import { randomUUID } from "node:crypto";
import type { Adapter, AdapterReport, TurnInput, TurnResult } from "../adapter-contract.js";
import type { CanonicalMessage, ToolCall } from "../contract-types.js";
import type { Op } from "../../ops/types.js";
import type { DecideOutcomeInput } from "./decide-outcome.js";
import type { ResolvedTurnLoopDeps } from "./turn-deps.js";
import type { DriveTurnResult } from "./types.js";
import type { ErrorEventBody } from "../types.js";
import { recoverAdapterThrow } from "./adapter-throw-recovery.js";
import { wordsForPeople } from "./unreachable-provider.js";
import { isDroppedAfterCalls, isDroppedTurn, recoverReportedAdapterError } from "./reported-adapter-recovery.js";
import { clearAdapterThrowStreak, recoverProviderOutage, type TurnActivity } from "./provider-recovery-ladder.js";
import { elapsedMs, monotonicNow } from "../elapsed.js";
import { carriedErrorFields, type ProviderErrorFields } from "../../provider-error.js";
import { isExternalIngestingTool, recordExternalIngestion } from "../../data-lineage/external.js";
import { PROVIDER_SEARCH_TOOL } from "../../providers/provider-web-search.js";
import { providerSearchChunk, providerSearchOf, withProviderSearches, type ProviderSearch } from "./provider-search-record.js";
import { holdCutOffThinking } from "./inject-drain.js";
import { noteStepCutOff } from "./interrupted-work.js";
import { ClosingWords } from "./closing-words.js";
import { wellFormedTurnInput } from "./well-formed-input.js";

/**
 * How often a model call that is only writing a tool call's arguments says so
 * on the op's stream. A worker wrote eight files in one call, six minutes with
 * no text and no finished call, and its job read "stalled 4m" the whole time
 * (Shop Helper, 2026-11-28).
 */
const WRITING_BEAT_MS = 5_000;

/** A reported adapter error, with what the provider's reply said when the
 *  adapter carried it (its status, its wait, its code). */
export interface AdapterError extends ProviderErrorFields {
  code: string;
  message: string;
  retryable: boolean;
}

/** Everything one returned model call produced, as the rest of the turn reads it. */
export interface ModelCall {
  result: TurnResult;
  finalized: CanonicalMessage[];
  /** The LIVE array the afterModelCall middlewares may push onto and tool
   *  dispatch reads — one reference for the whole turn. */
  toolCalls: ToolCall[];
  observedTools: string[];
  /** Reasoning streamed this turn (`heartbeat` = reasoning model streaming
   *  chain-of-thought, adapter-contract.ts). Bus-only, so nothing else records it. */
  sawReasoning: boolean;
  /** A reported (or watchdog-synthesized `stalled`) error; null on a clean call. */
  adapterError: AdapterError | null;
  /** The assistant's text across this call's finalized messages. */
  assistantText: string;
  /** What it said after the last tool that ran inside the call (closing-words.ts). */
  closingText?: string;
  modelMs: number;
}

export type ModelCallOutcome =
  | { kind: "returned"; call: ModelCall }
  /** The call ended the turn: a thrown error, or a reported one turned into a retry. */
  | { kind: "ended"; turnResult: DriveTurnResult };

type ModelCallDeps = Pick<ResolvedTurnLoopDeps,
  "emit" | "publishStreamChunk" | "createIdleWatchdog" | "readIdleTimeoutMs" | "extractText">;

export async function runModelCall(
  op: Op,
  adapter: Adapter,
  input: TurnInput,
  turnIdx: number,
  deps: ModelCallDeps,
): Promise<ModelCallOutcome> {
  const { emit, publishStreamChunk, createIdleWatchdog, readIdleTimeoutMs, extractText } = deps;
  const finalized: CanonicalMessage[] = [];
  const toolCalls: ToolCall[] = [];
  const observedTools: string[] = [];
  const providerSearches: ProviderSearch[] = [];
  const closing = new ClosingWords();
  let sawReasoning = false;
  let sawStreamContent = false;
  let adapterError: AdapterError | null = null;
  const activityOf = (): TurnActivity => ({ streamed: sawStreamContent, finalized: finalized.length, toolCalls: toolCalls.length, observedTools: observedTools.length });
  // The adapter's error reports go on the op's record once the call is over,
  // and not at all when the ladder waits the outage out: the chat shows an
  // `error` event as an error in the reply, and a wait is a status, not one.
  const reportedErrors: ErrorEventBody[] = [];
  const recordReportedErrors = (retried: boolean) => { for (const body of reportedErrors.splice(0)) emit(op.id, "error", retried ? { ...body, retried: true } : body); };

  // Idle-event detection — provider-agnostic. Watches the report stream
  // for ANY activity (stream chunks, tool calls, finalized messages,
  // errors). If nothing arrives for idleMs the adapter is assumed stuck
  // and we abort with reason "idle-stalled" so transports that recognize
  // it (warm-pool's reason matcher) can hard-kill the underlying CLI/HTTP
  // connection. Lives behind a shared watchdog so any future adapter
  // (xai, gemini, local) inherits it. The stall surfaces as adapterError.
  const idleMs = readIdleTimeoutMs();
  const watchdog = createIdleWatchdog({
    idleMs,
    onTimeout: () => {
      adapterError = { code: "stalled", message: `no adapter reports for ${idleMs}ms — model presumed stuck`, retryable: false };
      // Fire-and-forget — don't await; runTurn may still need a beat to
      // unwind. The reason propagates through the abort signal so
      // transports that watch reason (warm-pool kill on /idle|stalled|stop/)
      // do the right thing.
      void adapter.abort(new Error("idle-stalled"));
    },
  });

  // Time-component split for soak: how much of the turn was spent inside
  // the adapter's model call vs dispatching tools. Together with
  // commitMs (small, not separately tracked) and any caller-side prep,
  // they reconstruct where the turn's wall-clock went.
  const modelStart = monotonicNow();
  let lastWritingBeat = -WRITING_BEAT_MS;
  let result: TurnResult;
  try {
    result = await adapter.runTurn(wellFormedTurnInput(input), (r: AdapterReport) => {
      watchdog.noteActivity();
      if (r.kind === "heartbeat") {
        if (r.silent) return;
        sawReasoning = true;
        if (r.writing !== undefined && monotonicNow() - lastWritingBeat >= WRITING_BEAT_MS) {
          lastWritingBeat = monotonicNow();
          publishStreamChunk(op.id, { writing: r.writing });
        }
        return;
      }
      if (r.kind === "retry_notice") {
        // The adapter is about to re-send a request the provider refused.
        // A status line for whoever watches the op, not content: it never
        // marks the turn as having streamed (event-pump.ts shows it). A
        // repaired request's notice gets its own id: an op's calls can each
        // repair once, all on the same attempt number, and the chat keeps one
        // notice per repair (chat-stream-reducer.js).
        publishStreamChunk(op.id, { providerRetry: { attempt: r.attempt, of: r.of, waitMs: r.waitMs, reason: r.reason, retryAt: Date.now() + r.waitMs, durable: false, ...(r.repair ? { repair: r.repair, repairId: randomUUID() } : {}) } });
        return;
      }
      if (r.kind === "reasoning_chunk") {
        // Live chain-of-thought. Rides the same ephemeral stream bus as text
        // (bus-only, never persisted) with a `reasoning` marker so the pump
        // maps it to a `reasoning` ServerEvent instead of answer text.
        sawReasoning = true;
        sawStreamContent = true;
        publishStreamChunk(op.id, { reasoning: true, delta: r.delta });
        return;
      }
      if (r.kind === "stream_chunk") {
        sawStreamContent = true;
        closing.heard(r.body);
        publishStreamChunk(op.id, r.body);
        return;
      }
      if (r.kind === "stream_redact") {
        // The adapter post-processed its already-streamed text (e.g.
        // tool-call extraction) and wants the UI to retract part of it.
        // Re-uses the stream-chunk publish path with a `replace: true`
        // marker so the client can swap the bubble's text rather than
        // append.
        closing.replaced(r.replacementText);
        publishStreamChunk(op.id, { replace: true, text: r.replacementText });
        return;
      }
      if (r.kind === "message_finalized") {
        finalized.push(r.message);
        return;
      }
      if (r.kind === "tool_call_requested") {
        toolCalls.push(r.call);
        return;
      }
      if (r.kind === "tool_observed") {
        observedTools.push(r.tool);
        closing.toolRan();
        // A provider's own web search ran on its servers: what it read never
        // passed LAX's untrusted-content wrapper, so the session is marked as
        // having taken in web content here (providers/provider-web-search.ts).
        // An mcp__ name is a tool that ran through LAX, which recorded it itself.
        if (op.sessionId && !r.tool.startsWith("mcp__") && isExternalIngestingTool(r.tool)) recordExternalIngestion(op.sessionId, undefined, r.tool);
        // ...and shown in the chat as the search it was (provider-search-record.ts).
        if (r.tool === PROVIDER_SEARCH_TOOL) {
          const search = providerSearchOf(r.arguments);
          providerSearches.push(search);
          publishStreamChunk(op.id, providerSearchChunk(search));
        }
        return;
      }
      if (r.kind === "error") {
        adapterError = { code: r.code, message: r.message, retryable: r.retryable, ...carriedErrorFields(r) };
        reportedErrors.push({ code: r.code, message: r.message, retryable: r.retryable, ...wordsForPeople(op, r) });
      }
    });
  } catch (e) {
    // Thrown (unreported) adapter error: a provider briefly down before the
    // turn produced anything is waited out (provider-recovery-ladder.ts);
    // anything else is adapter-throw-recovery.ts's.
    watchdog.disarm();
    const waiting = recoverProviderOutage(op, e, activityOf());
    if (waiting) return { kind: "ended", turnResult: waiting };
    return { kind: "ended", turnResult: recoverAdapterThrow(op, e, turnIdx, recordReportedErrors) };
  }
  watchdog.disarm();
  // (read via a typed local: adapterError is assigned inside the stream
  // callback, which TS's narrowing can't see — it types the direct read `never`)
  let reportedError = adapterError as AdapterError | null;
  const activity = activityOf();
  // The same for a reported one, before the dropped-turn and re-queue paths below.
  const waiting = reportedError ? recoverProviderOutage(op, reportedError, activity) : undefined;
  if (waiting) return { kind: "ended", turnResult: waiting };
  // A dropped connection reported as an error is recovered like a thrown one,
  // before the streak is cleared, so its retries stay bounded.
  if (isDroppedTurn(reportedError, activity)) {
    return { kind: "ended", turnResult: recoverAdapterThrow(op, new Error(reportedError.message), turnIdx, recordReportedErrors) };
  }
  // Dropped once its tool calls were in: the step stands without the error, as
  // one the model ended to have them run.
  if (isDroppedAfterCalls(reportedError, activity)) {
    recordReportedErrors(true);
    reportedError = null;
    result = { ...result, terminalReason: undefined, modelStop: "continue" };
  }
  // A model call that actually returned (success, or a reported kind:"error")
  // breaks the THROWN-error streak — the provider is responding again.
  clearAdapterThrowStreak(op.id);
  // A REPORTED over-window error (adapter converted the provider's
  // context_overflow/413 into kind:"error" instead of throwing) gets the same
  // forced-compact-and-retry as the thrown path — without this it would ride
  // adapterError straight to terminal "error" and kill the op. Bounded by the
  // recovery's own attempt cap; success clears the counter.
  const recoveredReport = recoverReportedAdapterError(op, reportedError, turnIdx, activity, recordReportedErrors);
  recordReportedErrors(false);
  if (recoveredReport) return { kind: "ended", turnResult: recoveredReport };
  // A reply the user's mid-turn message stopped: its reasoning goes to the
  // drain that delivers that message on the next turn (inject-drain.ts).
  if (result.cutOffByUser) {
    noteStepCutOff(op.id, turnIdx);
    if (result.cutOffByUser.thinking) holdCutOffThinking(op.id, result.cutOffByUser.thinking);
  }
  const modelMs = elapsedMs(modelStart);
  const kept = withProviderSearches(finalized, providerSearches);
  const assistantText = kept
    .filter(m => m.role === "assistant")
    .map(m => extractText(m.content))
    .join("");
  return {
    kind: "returned",
    call: { result, finalized: kept, toolCalls, observedTools, sawReasoning, adapterError: reportedError, assistantText, closingText: closing.text(), modelMs },
  };
}

/** The part of decideTurnOutcome's input that comes from the model call. */
export function modelCallSignals(call: ModelCall): Pick<DecideOutcomeInput,
  "finalized" | "toolCalls" | "observedTools" | "assistantText" | "closingText" | "adapterTerminalReason"
  | "modelSignaledDone" | "modelWantsToContinue" | "hasReasoning" | "adapterError" | "providerStop"> {
  const { result } = call;
  const payloadStop = (result.providerState?.providerPayload as Record<string, unknown> | undefined)?.stopReason;
  return {
    finalized: call.finalized,
    toolCalls: call.toolCalls,
    observedTools: call.observedTools,
    assistantText: call.assistantText,
    closingText: call.closingText,
    adapterTerminalReason: result.terminalReason ?? null,
    // The model's REAL stop signal (end_turn / stop), when the provider
    // carried it. decide-outcome trusts this to terminate even a non-silent
    // tool turn in one pass; absence → it falls back to shape inference.
    modelSignaledDone: result.modelStop === "ended",
    modelWantsToContinue: result.modelStop === "continue",
    // Reasoning is bus-only (never persisted into finalized), so decide-outcome
    // can't infer it from assistantText/finalized — thread the turn's real
    // signal so its interactive empty-turn terminator never truncates a
    // reasoning-only turn (HE-5).
    hasReasoning: call.sawReasoning,
    adapterError: call.adapterError,
    providerStop: typeof payloadStop === "string" ? payloadStop : undefined,
  };
}

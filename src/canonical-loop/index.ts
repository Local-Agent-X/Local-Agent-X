/**
 * canonical-loop — module entry point.
 *
 * Issue 03 lights up the loop: when an adapter factory has been registered
 * for the op (per-op or per-lane via runtime.ts), the entry also enqueues
 * the op and kicks the scheduler. The scheduler grants an in-process lease
 * to a worker, which drives the turn_loop until terminal and releases.
 *
 * Hard rules from the PRD that already apply:
 *   - Only canonical-loop writes canonical-events.jsonl.
 *   - Only canonical-loop writes `op.canonical.state` (via state-machine).
 *   - Adapters / public control APIs / workers from outside this module
 *     never write canonical state directly.
 */
import type { Op } from "../ops/types.js";
import { persistOpKeepingSignals } from "./op-persist.js";
import { resourceLocksForProvider } from "../ops/provider-matrix.js";
import { emit } from "./event-emitter.js";
import { resolveAdapterFactory } from "./runtime.js";
import { enqueueOp, pumpScheduler } from "./scheduler.js";
import { transitionOp } from "./state-machine.js";
import { readCanonicalEvents as readCanonicalEventsInternal } from "./store.js";
import type { CanonicalLane, StateChangedBody } from "./types.js";
import { registerDependencyWaiter, validateOpDependencies } from "./dependencies.js";
import { TROUBLE_TO_OTHERS } from "./public/others-words.js";
export {
  isCanonicalLoopEnabled,
  envVarForLane,
} from "./feature-flag.js";

export { decideSubmitRouting, type SubmitRouting } from "./router.js";
export { validateDependencyBatch } from "./dependencies.js";
export { admitDependencyBatch } from "./dependency-batch.js";
export {
  appendCanonicalEvent,
  readCanonicalEvents,
  readCanonicalEventsSince,
  nextEventSeq,
  insertOpTurn,
  readLatestOpTurn,
  readOpTurn,
  readOpTurns,
  appendOpMessage,
  readOpMessages,
  opRequestText,
} from "./store.js";

export {
  canonicalEventsPath,
  opTurnsDir,
  opTurnPath,
  opMessagesPath,
} from "./schema.js";

export type {
  CanonicalState,
  CanonicalLane,
  CanonicalEvent,
  CanonicalEventType,
  CanonicalOpFields,
  ExecutionPlacement,
  ExecutionPlacementDisposition,
  OpTurnRow,
  OpMessageRow,
  PendingApprovalRecord,
  ProviderStateEnvelope,
  RedirectInstruction,
  StateChangedBody,
  ToolCallSummary,
  ToolDispatchStatus,
} from "./types.js";
export { isDispatchFailure } from "./types.js";

// ── Issue 03 runtime surface ──────────────────────────────────────────────

export {
  registerAdapterForOp,
  unregisterAdapterForOp,
  setDefaultAdapterForLane,
  setToolDispatcher,
  getToolDispatcher,
  registerToolDispatcherForOp,
  unregisterToolDispatcherForOp,
  registerToolsForOp,
  unregisterToolsForOp,
  getToolsForOp,
  registerOpBaselineTokens,
  unregisterOpBaselineTokens,
  getOpBaselineTokens,
  resolveAdapterFactory,
  resetCanonicalRuntime,
  type AdapterFactory,
} from "./runtime.js";

export {
  enqueueOp,
  pumpScheduler,
  awaitIdle,
  resetScheduler,
  schedulerSnapshot,
  setLaneCapConfigReader,
  wakeExecutionPlacement,
  rebuildDependencyScheduling,
  registerCallerWorkAdmission,
  type CallerWorkAdmission,
  type LaunchRefusal,
} from "./scheduler.js";

export {
  type ToolDispatcher,
  type ToolDispatchResult,
  NotConfiguredToolDispatcher,
  functionToolDispatcher,
  envelopeStatusToDispatchStatus,
} from "./tool-dispatch.js";

export {
  getBus,
  setBus,
  resetBus,
  streamChannel,
  eventsChannel,
  type CanonicalBus,
  type BusListener,
} from "./bus.js";

export {
  emit as emitCanonicalEvent,
  publishStreamChunk,
} from "./event-emitter.js";

// ── Issue 04 public control API surface ───────────────────────────────────

export {
  opEventsSince,
  subscribeOpEvents,
  subscribeOpStream,
  reconnectOp,
  OP_EVENTS_FROM_BEGINNING,
  type OpEventsSinceResult,
  type OpEventsSinceOk,
  type OpEventsSinceErr,
  type ReconnectResult,
  type ReconnectOk,
  type ReconnectErr,
  type CanonicalEventListener,
  type StreamChunkListener,
} from "./control-api.js";

// ── Issue 05 public control API surface (pause / resume) ──────────────────

export {
  opPause,
  opResume,
  type ControlResult,
  type ControlOk,
  type ControlErr,
} from "./control-api.js";

export {
  signalChannel,
  publishSignal,
  subscribeOpSignals,
  type CanonicalSignal,
  type CanonicalSignalKind,
  type PauseSignal,
  type ResumeSignal,
  type CancelSignal,
  type SignalListener,
} from "./signals.js";

// ── Issue 06 public control API surface (cancel mid-stream) ───────────────

export { opCancel, opSendParkedNow } from "./control-api.js";

// ── Issue 07 public control API surface (redirect, latest-wins) ───────────

export {
  opRedirect,
  opRedirectOnce,
  type RedirectControlResult,
  type RedirectControlErr,
} from "./control-api-redirect.js";

export { type RedirectSignal } from "./signals.js";

// Words someone other than the owner put into a running op make it theirs.
export { opTakeWordsFrom } from "./control-api-messaged-by.js";

// ── Durable pending-approval control surface ──────────────────────────────
export { opResolveApproval, recordApprovalRequested, recordApprovalResolved, readPendingApproval, consumePendingApproval, resolveExpiredPendingApproval, type ApprovalControlResult, type ApprovalControlOk, type ApprovalControlErr, type ApprovalResolution } from "./control-api-approvals.js";

// ── Issue 08 lease + crash-recovery surface ───────────────────────────────
export { acquireLease, heartbeatLease, releaseLease, isLeaseExpired, getLeaseConfig,
  setLeaseConfig, setLeaseClock, resetLeaseConfig, _setLeaseRaceHookForTest, clearObservedExpiredLease,
  withObservedExpiredLeaseRecovery, leaseClaimFromOp, type LeaseConfig, type LeaseClaim,
  type LeaseAcquireResult, type LeaseActionResult, type LeaseRecoveryResult,
  type LeaseRecoveryRunResult } from "./lease.js";

export {
  recoverStaleOp,
  recoverStaleOps,
  sweepStaleCanonicalOps,
  sweepStaleCanonicalOpsCooperatively,
  type RecoveryOutcome,
  type RecoveryOutcomeKind,
} from "./recovery.js";
export { startRecoveryJanitor } from "./recovery-janitor.js";

export { sweepRecovers } from "./recoverable.js";
export { failUnsubmittedOp } from "./unsubmitted-op.js";
export { evictWorker, isHeldByScheduler } from "./scheduler.js";

// without releasing its lease. Lease will expire on its own and
// `recoverStaleOp` can then recover it. Underscore marks it internal.
export { _pauseHeartbeat } from "./worker.js";

// ── Issue 09 Anthropic adapter ────────────────────────────────────────────

export {
  AnthropicAdapter,
  createAnthropicAdapter,
  ANTHROPIC_ADAPTER_NAME,
  ANTHROPIC_ADAPTER_VERSION,
  PROVIDER_STATE_MAX_BYTES_DEFAULT,
  type AnthropicAdapterOptions,
  type AnthropicTransport,
  type AnthropicTransportRequest,
  type TransportEvent,
  type TransportMessage,
  type TransportTool,
} from "./adapters/anthropic.js";

// ── Issue 11 Codex adapter (v1.1 canary) ────────────────────────────────────

export {
  CodexAdapter,
  createCodexAdapter,
  CODEX_ADAPTER_NAME,
  CODEX_ADAPTER_VERSION,
  type CodexAdapterOptions,
} from "./adapters/codex.js";

export { listActiveCanonicalOps, type ActiveCanonicalOp } from "./active-ops.js";
export { isOpUnderway } from "./op-underway.js";
export { listLiveWorkers, type LiveWorker } from "./live-workers.js";
export { awaitCanonicalOp, awaitOpRunning, type AwaitRunningResult } from "./await-op.js";
// A child session's lineage at spawn: the agency run driver inherits the
// parent's taint and ingestion through this, as delegated ops do at bind.
export { adoptAgentRun, executionSessionOf, inheritSessionLineage, returnSessionLineage } from "./delegated-session-lineage.js";

export {
  runChatViaCanonical,
  type CanonicalChatContext,
} from "./chat-runner.js";

export {
  runAgentViaCanonical,
  agentRunShortfall,
  type CanonicalAgentOptions,
} from "./agent-runner.js";

export {
  makeChatToolDispatcher,
  type ChatToolDispatcherOptions,
} from "./chat-tool-dispatcher.js";

// ── Interface seal: promoted earned exports ───────────────────────────────
// Symbols external consumers used to deep-import; the boundary is now sealed
// (see interface-seal.test.ts). NOTE: the app-build adapter surface lives
// ONLY in ./public/build-adapters.ts — re-exporting it here would pull the
// app-build verification stack into every index consumer and mint cycles.

// Instruction ledger / enforced plan mode + render/design verification
// bridge (light sub-barrels; in-orbit consumers import them directly).
export * from "./public/plan-ledger.js";
export * from "./public/verify-bridge.js";

// Leaf op facts (isDispatchFailure and the op types are exported above).
export { isTerminalState, type TerminalState } from "./terminal-states.js";
export { isSeededHistoryRow, isUserMessageRow } from "./public/message-ids.js";
export { dropFinishedRunsReplayedHistory, type ReplayedHistoryTrim } from "./finished-op-history.js";
export { resolveTerminalOpStatus, type TerminalOpResolution, type TerminalOpStatus } from "./checkpoint-stop.js";
export { registerWorkTreeFingerprint, type WorkTreeFingerprint } from "./work-check-in.js";
export { isEmbeddingModel } from "./model-capabilities.js";

// What a queued op waits for when an earlier worker still holds it (op_status).
export { earlierWorkerFor } from "./agent-runner/queued-beat.js";

// Chat/session bridge helpers.
export { opMessageRowToChatParam } from "./chat-runner.js";
export { liveConversationOf } from "./session-conversation.js";
export { extractFinalAssistantText } from "./session-bridge-extractors.js";
export { getSessionBaselineTokens, noteEstimatedOverhead, sessionOverheadTokens } from "./session-baseline.js";
export { persistOpKeepingSignals } from "./op-persist.js";

// Runtime fallback adapter for ops recovered without a live registration.
export { lostRegistrationAdapterFactory } from "./runtime.js";

export { runWorker, type WorkerHandle } from "./worker.js";
export { driveTurn, type DriveTurnResult } from "./turn-loop.js";
export { seedInitialUserMessage, buildInitialUserContent } from "./initial-prompt.js";
export { commitTurn, type CommitTurnInput, type CommitTurnOutput, type CommitTurnMessage } from "./checkpoint.js";
export {
  transitionOp,
  isTerminalCanonicalState,
  IllegalTransitionError,
  registerTerminalObserver,
} from "./state-machine.js";

/**
 * Sole entry point invoked by `op_submit_async`. Synchronous bookkeeping;
 * loop driving is
 * fire-and-forget via the scheduler.
 *
 * Behavior:
 *   - Mutates `op` to set `canonical.flagValue=true`, `canonical.state="queued"`,
 *     and the additive PRD §9 columns to their initial values (mostly null).
 *   - Persists the op, keeping any control signal (a cancel, pause or
 *     redirect) already recorded on disk: a Stop that lands between the
 *     caller's writeOp and this entry must reach the pre-lease check.
 *   - Emits exactly one `state_changed` event with body
 *     `{ from: null, to: "queued", reason: "submitted" }`.
 *   - If an adapter factory has been registered for this op (per-op or
 *     per-lane via `registerAdapterForOp` / `setDefaultAdapterForLane`), the
 *     entry also enqueues the op and kicks the scheduler. With no adapter
 *     registered, the op stays at `queued` — the same skeleton behavior as
 *     Issue 01, used by tests that don't drive a loop.
 *
 * NOTE: signature unchanged from Issue 01 for API compatibility. Routing is
 * canonical-only; see PRD §17.
 */
export function canonicalLoopEntry(
  op: Op,
  opts: { sessionId?: string; confirmRunning?: boolean } = {},
): void {
  const dependencyIds = validateOpDependencies(op);
  if (dependencyIds.length) op.dependsOn = dependencyIds;
  if (!op.canonical) op.canonical = {};
  op.canonical.flagValue = true;
  op.canonical.state = "queued";
  if (opts.sessionId) op.canonical.sessionId = opts.sessionId;
  if (op.canonical.leaseOwner === undefined) op.canonical.leaseOwner = null;
  if (op.canonical.leaseExpiresAt === undefined) op.canonical.leaseExpiresAt = null;
  if (op.canonical.pauseRequestedAt === undefined) op.canonical.pauseRequestedAt = null;
  if (op.canonical.cancelRequestedAt === undefined) op.canonical.cancelRequestedAt = null;
  if (op.canonical.redirectInstruction === undefined) op.canonical.redirectInstruction = null;
  if (op.canonical.redirectReceivedAt === undefined) op.canonical.redirectReceivedAt = null;
  if (op.canonical.currentTurnIdx === undefined) op.canonical.currentTurnIdx = null;
  if (op.canonical.currentCheckpointId === undefined) op.canonical.currentCheckpointId = null;

  // Stamp the singleton-resource locks this op holds while scheduled, derived
  // from its routed provider (the chat + agent runners set
  // contextPack.routing.preferredProvider to the resolved provider). A local-GPU
  // op gets ["gpu:0"] so the scheduler serializes it against other local-GPU ops
  // on the single GPU; hosted ops get none and are never gated. Only stamp when
  // the op didn't already carry locks and only when non-empty, so a hosted op's
  // persisted shape (and every existing lock-free op) is byte-unchanged.
  if (op.resourceLocks === undefined) {
    const locks = resourceLocksForProvider(op.contextPack?.routing?.preferredProvider, op.lane);
    if (locks.length) op.resourceLocks = locks;
  }

  persistOpKeepingSignals(op);
  registerDependencyWaiter(op);

  const body: StateChangedBody = { from: null, to: "queued", reason: "submitted" };
  emit(op.id, "state_changed", body);

  // Issue 03: if there's an adapter to drive this op, schedule it. If not,
  // we must NOT leave the op queued forever (PRD §3 lifecycle invariant).
  // Fail-fast happens on the next microtask so the synchronous bookkeeping
  // contract from Issue 01 (return-with-state="queued" + one event) is
  // preserved for callers that read on the same task.
  if (resolveAdapterFactory(op)) {
    enqueueOp(op.id, op.lane as CanonicalLane);
    pumpScheduler();
    // confirmRunning is accepted for forward-compat with callers that
    // pass it. The truthful "did it actually start" answer comes from
    // calling awaitOpRunning directly (see op_submit_async). A previous
    // implementation fired a background subscriber here for a passive
    // warn-log; it raced with the test runner's awaitState pattern on
    // CI Linux and was dropped.
    void opts.confirmRunning;
  } else {
    queueMicrotask(() => failForMissingAdapter(op));
  }
}

/**
 * Fail an op cleanly when no adapter factory is registered for its
 * lane/provider. Emits a canonical `error` event with `code: "adapter_error"`
 * and transitions queued → failed. Defensive against double-firing — if the
 * op is no longer in `queued`, this is a no-op. Also rechecks for a
 * late-registered adapter (caller registered between submit and this
 * microtask firing — common in Issue 08 recovery tests that register
 * after synthesizing state) and routes to the scheduler instead of
 * failing.
 */
function failForMissingAdapter(op: Op): void {
  if (op.canonical?.state !== "queued") return;
  // Defensive (Issue 08): if the op has progress beyond the initial submit
  // event, some other path is managing it (recovery emitted lease_lost +
  // state_changed running→queued, opPause/Cancel/Redirect ran, etc.). The
  // fail-safe was queued before any of that happened — defer to whoever
  // owns the op now. Without this guard, a recovered op would race the
  // replacement worker's launch and end up at `failed`.
  if (readCanonicalEventsInternal(op.id).length > 1) return;
  if (resolveAdapterFactory(op)) {
    enqueueOp(op.id, op.lane as CanonicalLane);
    pumpScheduler();
    return;
  }
  emit(op.id, "error", {
    code: "adapter_error",
    message: `no adapter factory registered for op ${op.id} (lane=${op.lane})`,
    retryable: false,
    othersMessage: TROUBLE_TO_OTHERS,
  });
  try {
    transitionOp(op, "failed", "adapter_not_configured");
  } catch {
    // State machine rejected — op already left queued. Leave alone.
  }
}

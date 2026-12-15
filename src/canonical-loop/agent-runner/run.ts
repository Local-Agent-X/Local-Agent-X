/**
 * Non-chat canonical-loop runner.
 *
 * Promise-based equivalent of `runChatViaCanonical` for callers that do not
 * stream events to a UI: cron missions, autopilot rounds, memory-dream
 * consolidation. Takes a runAgent-style signature (userMessage, history,
 * options) and returns an `AgentTurn`-shaped Promise so existing callers
 * swap with minimal diff.
 *
 * Wall-clock-ceiling: `options.wallClockMs` is stamped onto the op's
 * `budget.maxWallTimeMs`. The worker enforces it — the single place every
 * entry path shares — so cron/autopilot/sub-agent runs and chat turns all
 * get the same ceiling from one source instead of each runner arming its
 * own timer. No outside-the-loop AbortController.
 *
 * External cancel: `options.signal` is wired to also call `opCancel`, so
 * callers that need an external cancel hook (e.g. cron's `registerRunAbort`
 * for "stop this running mission" API endpoints) keep their existing
 * AbortController interface — the signal now routes through canonical.
 *
 * Middleware stack: installs the default canonical safety stack on first
 * call (same opt-in mechanism `chat-runner` uses, sharing the same
 * `activeStack` module-level state).
 */
import { randomUUID } from "node:crypto";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { newOpId, writeOp } from "../../ops/op-store.js";
import { buildContextPack } from "../../ops/context-pack-builder.js";
import { getRetryPolicy } from "../../ops/heartbeat.js";
import { trackOpForSession } from "../../ops/session-bridge.js";
import type { Op, OpLane, OpVisibility, TaskDelegation } from "../../ops/types.js";
import type { AgentTurn } from "../../types.js";

import { canonicalLoopEntry } from "../index.js";
import {
  unregisterToolDispatcherForOp,
  unregisterToolsForOp,
} from "../runtime.js";
import { enableDefaultMiddlewareStack, getActiveMiddlewareStack } from "../middlewares/host.js";
import { opCancel, subscribeOpEvents, subscribeOpStream } from "../control-api.js";
import { beatWhileQueued } from "./queued-beat.js";
import { readOpTurns } from "../store.js";
import { opCommittedWork } from "../../committing-tool-check.js";
import { editsFilesWith } from "../work-check-in.js";
import type { CanonicalEvent, StateChangedBody } from "../types.js";
import { isTerminalState, type TerminalState } from "../terminal-states.js";
import { createLogger } from "../../logger.js";

import { type CanonicalAgentOptions, DEFAULT_WALL_CLOCK_MS } from "./types.js";
import { registerProviderAdapter, resolveAgentProviderRuntime } from "./register-adapter.js";
import { buildAgentRuntimeSurface, installOpToolRuntime } from "./runtime-surface.js";
import { forwardRelayedToolEvents } from "./relayed-tool-events.js";
import { sealDelegatedRuntime } from "../runtime-integrity.js";
import { seedOpMessages } from "../chat-runner/seed-messages.js";
import { collectMessages, mapStopReason } from "./collect-result.js";
import { prepareCanonicalAgentPrompt, splitForChatThread } from "./prompt.js";
import { waitForPlaceInLine } from "../../rate-limit-line.js";

const logger = createLogger("canonical-loop.agent-runner");

/**
 * Pure map: the running per-op token total to relay from a canonical event, or
 * `null` when the event isn't a turn_committed or carries no usable numeric
 * total. checkpoint.ts stamps `usage.totalTokens` onto every turn_committed via
 * aggregateOpUsage(op.id) — the same field session-bridge-observer.ts forwards
 * for the bg_op path. Extracted so the forward's contract (only turn_committed,
 * only numeric totals) is unit-testable without the canonical harness.
 */
export function usageTotalFromEvent(event: CanonicalEvent): number | null {
  if (event.type !== "turn_committed") return null;
  const usage = event.body?.usage as { totalTokens?: number } | undefined;
  const total = usage?.totalTokens;
  return typeof total === "number" ? total : null;
}

export function createAgentOperation(args: {
  opType: string;
  userMessage: string;
  contextPack: Op["contextPack"];
  lane: OpLane;
  sessionId: string;
  taskProvenance?: Op["taskProvenance"];
  delegation?: TaskDelegation;
  /** Who started the work, when not the owner; kept even for a harness-written task. */
  startedBy?: Op["startedBy"];
}): Op {
  return {
    id: newOpId(`op_${args.opType}`),
    sessionId: args.sessionId,
    type: args.opType,
    task: args.userMessage,
    taskProvenance: args.taskProvenance,
    ...(args.delegation?.parentOpId ? { parentOpId: args.delegation.parentOpId } : {}),
    ...(args.delegation ? { inheritedConstraints: args.delegation.inheritedConstraints } : {}),
    ...(args.startedBy ? { startedBy: args.startedBy } : {}),
    contextPack: args.contextPack,
    lane: args.lane,
    retryPolicy: getRetryPolicy(args.opType),
    ownerId: "local-user",
    visibility: "private" as OpVisibility,
    status: "pending",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
  };
}

/** What a run's op records of who asked for it: a harness-written task keeps
 *  only who started the work (its words are the app's, so it inherits no
 *  bans), an agent-written one its whole delegation. */
export function agentRunLineage(
  options: Pick<CanonicalAgentOptions, "harnessAuthoredTask" | "delegation">,
): Pick<Parameters<typeof createAgentOperation>[0], "taskProvenance" | "delegation" | "startedBy"> {
  return {
    taskProvenance: options.harnessAuthoredTask ? "harness" : options.delegation ? "agent" : undefined,
    delegation: options.harnessAuthoredTask ? undefined : options.delegation,
    startedBy: options.delegation?.startedBy,
  };
}

/** The provider, prompt and context pack the op will run with, resolved
 *  before any op exists. Null when the caller's signal aborted meanwhile: a
 *  Stop during setup has no op to cancel yet, so nothing is created. */
async function prepareAgentSubmission(
  userMessage: string,
  history: ChatCompletionMessageParam[],
  options: CanonicalAgentOptions,
  lane: OpLane,
  wallClockMs: number,
): Promise<{ preparedRuntime: Awaited<ReturnType<typeof resolveAgentProviderRuntime>>; contextPack: Op["contextPack"] } | null> {
  if (options.signal?.aborted) return null;
  // While the model is refusing with a rate limit, background work starts at
  // its place in line instead of adding a call to the refusal (rate-limit-line.ts),
  // beating as it waits so a watcher's silence limit does not end it.
  if (lane !== "interactive") {
    await waitForPlaceInLine(options.model, options.signal, () => options.onEvent?.({ type: "op_heartbeat", phase: "model" }));
  }
  if (options.signal?.aborted) return null;
  const preparedRuntime = await resolveAgentProviderRuntime(options);
  await prepareCanonicalAgentPrompt(
    options,
    history,
    preparedRuntime.resolvedRuntime.localModelCapabilityProfile,
  );

  const contextPack = await buildContextPack({
    description: userMessage,
    successCriteria: [],
    constraints: [],
    lane,
    preferredProvider: options.provider,
    targetPin: options.targetPin,
    // The credential this op actually runs on. cost-recording.ts books the
    // op's ledger row under routing.authSource and checkpoint-stop.ts judges
    // the spend ceiling by it; isBillableSource(undefined) is TRUE by design,
    // so leaving it off counted every cron / dream / voice / skill-review /
    // autopilot op on a subscription (oauth) box as real API spend.
    authSource: preparedRuntime.credential.source,
    budget: {
      maxIterations: options.maxIterations || 30,
      maxWallTimeMs: wallClockMs,
    },
  });
  contextPack.promptTelemetry = options.promptTelemetry;
  if (options.workRoot) contextPack.routing.workRoot = options.workRoot;
  if (options.workRoot && editsFilesWith(options.tools)) contextPack.routing.editsFiles = true;
  if (options.buildWorker && options.workRoot) contextPack.routing.buildWorker = true;
  if (options.buildReviewer && options.workRoot) contextPack.routing.buildReviewer = true;
  if (options.toolReach?.length) contextPack.routing.toolReach = [...options.toolReach];
  if (options.reasoningEffort) contextPack.routing.reasoningEffort = options.reasoningEffort;
  if (options.signal?.aborted) return null;
  return { preparedRuntime, contextPack };
}

function abortedBeforeSubmit(): AgentTurn {
  return {
    messages: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    stopReason: "abort",
    committedWork: false,
  };
}

export async function runAgentViaCanonical(
  userMessage: string,
  history: ChatCompletionMessageParam[],
  options: CanonicalAgentOptions,
): Promise<AgentTurn> {
  if (getActiveMiddlewareStack().length === 0) {
    enableDefaultMiddlewareStack();
  }

  const opType = options.opType ?? "agent_turn";
  const lane: OpLane = options.lane ?? "background";
  const wallClockMs = options.wallClockMs ?? DEFAULT_WALL_CLOCK_MS;
  const sessionId = options.sessionId ?? `agent-${randomUUID().slice(0, 8)}`;

  const prepared = await prepareAgentSubmission(userMessage, history, options, lane, wallClockMs);
  if (!prepared) return abortedBeforeSubmit();
  const { preparedRuntime, contextPack } = prepared;
  const recalledContext = splitForChatThread(options, sessionId);

  const op = createAgentOperation({ opType, userMessage, contextPack, lane, sessionId, ...agentRunLineage(options) });

  // Resolve and install every non-durable runtime dependency before the op is
  // visible to session tracking or the durable stores. A failed credential,
  // endpoint, adapter, or surface admission must not leave a ghost operation.
  await registerProviderAdapter(op, options, sessionId, preparedRuntime);
  if (op.runtimeDescriptor?.kind !== "delegated-op" || op.runtimeDescriptor.adapter !== "provider-exact") {
    throw new Error("agent runtime did not produce an exact delegated descriptor");
  }
  const { integrity: _integrity, ...runtimeIdentity } = op.runtimeDescriptor;
  op.runtimeDescriptor = sealDelegatedRuntime(op.id, {
    ...runtimeIdentity,
    surface: buildAgentRuntimeSurface(options, sessionId),
  });

  trackOpForSession(op.id, sessionId, userMessage);
  writeOp(op);
  seedOpMessages(op.id, { cleanHistory: history, images: options.images }, userMessage, recalledContext);

  // Bridge canonical opCancel → tool-execution AbortSignal so subprocesses
  // (self_edit's claude -p, build_app's codex --full-auto) actually die on
  // Stop instead of running to natural completion while the op hangs in
  // `cancelling`. Composes with the caller's optional external signal.
  // installOpToolRuntime owns the dispatcher/tool registrations (shared with
  // the delegated-op submit path); the returned bridge is disposed in finally.
  const cancelBridge = installOpToolRuntime(op, {
    tools: options.tools,
    security: options.security,
    toolPolicy: options.toolPolicy,
    threatEngine: options.threatEngine,
    rbac: options.rbac,
    callerRole: options.callerRole,
    sessionId,
    callContext: options.callContext ?? "api",
    runId: options.runId,
    onEvent: options.onEvent,
    signal: options.signal,
  });

  let terminal: TerminalState | null = null;
  let errorMessage: string | undefined;
  let errorCode: string | undefined;
  let waiter: (() => void) | null = null;
  const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };

  const offEvents = subscribeOpEvents(op.id, (event: CanonicalEvent) => {
    if (event.type === "state_changed") {
      const body = event.body as StateChangedBody | undefined;
      const to = body?.to;
      if (isTerminalState(to)) {
        terminal = to;
        wake();
      }
      return;
    }
    // A turn opens with its model call: the run is now waiting on the model,
    // which is what a watcher should say of a quiet stretch that follows,
    // whatever the provider streams meanwhile (some send a tool call whole).
    if (event.type === "turn_started") options.onEvent?.({ type: "op_heartbeat", opId: op.id, phase: "model" });
    if (event.type === "error" && !errorMessage) {
      const b = (event.body ?? {}) as Record<string, unknown>;
      errorCode = (b.code as string | undefined) ?? "error";
      const message = (b.message as string | undefined) ?? "(no message)";
      errorMessage = `${errorCode}: ${message}`;
    }
    // Relay the running per-op token total onto the caller's live channel so
    // an agent_spawn card (keyed by runId) can render a ticking token bar. The
    // driver's onEvent closure (handler-events.ts) keys it to its agentId and
    // broadcasts an agent-update. Additive: existing state_changed/error
    // handling is untouched. No-op when onEvent is absent or no numeric total.
    const usageTotal = usageTotalFromEvent(event);
    if (usageTotal !== null) options.onEvent?.({ type: "usage", totalTokens: usageTotal });
  });
  // A run whose tools run in the worker process: the tool side's events come
  // back through its session (relayed-tool-events.ts).
  const offToolEvents = options.onEvent ? forwardRelayedToolEvents(op.id, sessionId, options.onEvent) : () => {};
  const stopQueuedBeat = beatWhileQueued(op.id, options.onEvent);

  // Adapter-emitted text deltas live on a separate bus channel (chat-runner
  // drains them with subscribeOpStream and yields `{ type: "stream", delta }`
  // SSE events). Tool start/end/progress events reach options.onEvent
  // through the chat-tool-dispatcher → executeToolCalls bridge (through the
  // relayed session events above when the tools run in another process), but stream
  // chunks have no equivalent path on this runner. Without this bridge the
  // sub-agent's live text doesn't reach handler:agent-output and the AGENTS
  // sidebar sits silent during a spawned agent's reply (P4.C4 finding).
  const offStream = options.onEvent
    ? subscribeOpStream(op.id, (chunk) => {
        const c = chunk as { delta?: string; replace?: boolean; text?: string; reasoning?: boolean; stopped?: boolean; reason?: string; debug?: string; firedBy?: string; writing?: string } | null;
        // The model is writing a tool call's arguments: alive, nothing to show yet.
        if (typeof c?.writing === "string") {
          options.onEvent!({ type: "op_heartbeat", opId: op.id, phase: "writing", ...(c.writing ? { activeTool: c.writing } : {}) });
          return;
        }
        // Out-of-band stop notice (e.g. the degenerate-output stream guard)
        // rides the bus as a marker chunk with no delta; map it to the same
        // `stopped` ServerEvent the chat-runner's event-pump emits so this
        // lane's consumers (voice, spawned agents) can react instead of just
        // going silent. Mirrors chat-runner/event-pump.ts.
        if (c?.stopped === true) {
          options.onEvent!({
            type: "stopped",
            reason: typeof c.reason === "string" && c.reason.length > 0 ? c.reason : "Stream stopped early.",
            ...(typeof c.debug === "string" ? { debug: c.debug } : {}),
            ...(typeof c.firedBy === "string" ? { firedBy: c.firedBy } : {}),
          });
          return;
        }
        if (c?.replace === true) {
          options.onEvent!({ type: "stream", replace: true, text: c.text ?? "" });
          return;
        }
        if (c?.reasoning === true) {
          const rd = c.delta;
          if (typeof rd === "string" && rd.length > 0) options.onEvent!({ type: "reasoning", delta: rd });
          return;
        }
        const delta = c?.delta;
        if (typeof delta !== "string" || delta.length === 0) return;
        options.onEvent!({ type: "stream", delta });
      })
    : () => {};

  // External signal → opCancel. Preserves the cron service's existing
  // registerRunAbort interface for cancel-from-API while routing the
  // actual abort through canonical instead of the AbortController bypass.
  const onSignalAbort = () => {
    logger.info(`[agent-runner] op ${op.id} received external abort signal — issuing opCancel`);
    opCancel(op.id, "external-signal");
  };
  if (options.signal) {
    if (options.signal.aborted) onSignalAbort();
    else options.signal.addEventListener("abort", onSignalAbort);
  }

  try {
    canonicalLoopEntry(op, { sessionId });
    logger.info(`[agent-runner] submitted op ${op.id} type=${opType} lane=${lane} model=${options.model} wallClock=${wallClockMs}ms tools=${options.tools.length}`);

    while (terminal === null) {
      await new Promise<void>(r => { waiter = r; });
    }

    const messages = collectMessages(op.id, history, userMessage, options.systemPrompt);
    const stopReason = mapStopReason(op.id, terminal, errorCode);
    // Authoritative committing-work signal from the host.ts ledger: a turn's
    // toolCallSummary only proves work when resultStatus === "ok". This status
    // is stripped from AgentTurn.messages, so it must be computed here where
    // op.id is in scope and the result-guard downstream can trust it.
    const committedWork = opCommittedWork(readOpTurns(op.id));
    const result: AgentTurn = {
      messages,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      stopReason,
      committedWork,
      opId: op.id,
    };
    if (errorMessage && stopReason === "error") {
      result.errorMessage = errorMessage;
      result.errorCode = errorCode;
    }
    return result;
  } finally {
    if (options.signal) options.signal.removeEventListener("abort", onSignalAbort);
    offEvents();
    offStream();
    offToolEvents();
    stopQueuedBeat();
    cancelBridge.dispose();
    unregisterToolDispatcherForOp(op.id);
    unregisterToolsForOp(op.id);
  }
}

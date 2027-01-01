import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ToolDefinition, ToolResult, ServerEvent } from "../types.js";
import type { SecurityLayer } from "../security/index.js";
import type { ToolPolicy } from "../tool-policy/index.js";
import type { ThreatEngine } from "../threat/threat-engine.js";
import type { RBACManager, Role } from "../rbac.js";
import { ok, statusOf } from "../tools/result-helpers.js";
import { toolMessage } from "./tool-message-carry.js";

import type { CallContext } from "../security/layer/types.js";
import type { Ask } from "./standing-asks.js";

export type { CallContext };

export interface ToolCallContext {
  readonly tc: { id: string; name: string; arguments: string };
  readonly toolMap: Map<string, ToolDefinition>;
  readonly security: SecurityLayer;
  readonly toolPolicy?: ToolPolicy;
  threatEngine?: ThreatEngine;
  readonly rbac?: RBACManager;
  readonly callerRole?: Role;
  readonly sessionId?: string;
  /** Stable run id when this tool call is part of an agent run (canonical-loop
   *  agent-runner threads its agentId/runId through here). Absent for chat
   *  turns, MCP bridge calls, and other ad-hoc dispatches — the trace
   *  emit-phase short-circuits when absent. */
  readonly runId?: string;
  /** Canonical operation id used to isolate the run rules' state. */
  readonly operationId?: string;
  readonly onEvent?: (event: ServerEvent) => void;
  readonly signal?: AbortSignal;
  readonly priorMessages?: ChatCompletionMessageParam[];

  readonly callContext: CallContext;
  args: Record<string, unknown>;
  tool?: ToolDefinition;
  riskLevel: "low" | "medium" | "high";
  approvalContext: string;
  /** The whole call as a sentence a spoken question can say (approval-context.ts). */
  approvalAction?: string;
  /** The reasons gates found to put this call to a person, each of a kind
   *  that says what may settle it (standing-asks.ts). Only `addAsk` adds one;
   *  the approval phase owns the prompt. */
  asks?: Ask[];
  /** This call uses a secret the user only pasted (pasted-secret-gate.ts): it is
   *  never parked with that in it. */
  usesPastedSecret?: boolean;
  /** Set by the approval phase when the user said yes to this call, on its
   * card or by a remembered "always allow" for its scope. */
  approvedByUser?: true;
  /** Set by the approval phase when Agent in Command answered this call's
   * card yes for the owner. Never read as the owner's own click. */
  approvedInCommand?: true;
  /** Set when this dispatch consumed the user's one-shot yes to this exact
   * call (deferred-call.ts takeOwnerYes). Every later gate in the same
   * dispatch that would park, refuse or prompt for want of a person reads it
   * instead of asking again, for the reasons it covers; nothing else sets it. */
  ownerYes?: import("./owner-yes.js").OwnerYes;
  /** What the user's yes settled in the approval phase, kept for a gate further
   *  on that asks for more: the next question's yes must answer these too. */
  answered?: readonly Ask[];
  /** Set right before the call runs in a chat restricted after a leak: whether
   *  the restriction covers it (restricted-call-gate.ts). */
  restrictionCovered?: boolean;
  /** The content (sha256) of each file the restriction judged the call by, right
   *  before it ran: the tool sends nothing else (checkedFilesOf). */
  checkedFiles?: string[];
  /** Set by the PreToolUse hook phase when a user hook rewrote the args.
   * enforcePolicyPhase consumes it: applies the rewrite to `args`, then
   * re-runs the security + validation gates on the rewritten call. */
  hookRewrittenArgs?: Record<string, unknown>;

  /** Set by the claim check (claim-clash-gate.ts) when this call writes files
   *  another agent working in parallel is changing: the clashes it raised, and
   *  the note that leads the result. */
  claimClashes?: import("../agency/work-claims.js").Clash[];
  coordinationNote?: string;

  /** Set by the approval phase when this call publishes (publish-review-gate.ts):
   * the pre-publish review, noted onto the tool result after it runs. */
  publishReview?: import("../canonical-loop/public/publish-review.js").PublishReview;
  /** With it: what the call sends and where, for publish-follow-ups-settle.ts. */
  publishParts?: readonly import("../publish-review/change-set-types.js").ChangeSetPart[];

  /** Set by the commit review (commit-review-gate.ts) when the commit runs
   *  after a review that held nothing back: its note, put on the result. */
  commitReviewNote?: string;

  /** Set by the rollback-capture phase when the call names files it may
   *  change: their bytes from before, put on record after the call for what it
   *  did change, for the chat's Undo (capture-rollback.ts). */
  rollback?: import("../autonomy/rollback.js").PendingCapture;

  /** Set when this call carried `advance_plan: true` and moved the session's
   *  step list on: the list after it, put on the call's result
   *  (step-advance-carry.ts). */
  stepPlan?: import("../tools/task-tools.js").PlanStep[];

  /** The chat's step this call is one of, which Send now may end (cut-short.ts). */
  step?: import("./cut-short.js").Step;

  /** What the threat engine read this call's result as, for the call's audit
   *  record (call-audit.ts). Unset when the run has no engine. */
  threatReading?: Pick<ReturnType<ThreatEngine["evaluateToolResult"]>, "threatScore" | "threatLevel" | "dataLabels">;

  startedAt?: number;
  result?: ToolResult;
  /** Set when ctx.result was satisfied WITHOUT the tool executing in THIS
   * invocation: a side-effect-journal decision that suppressed execution
   * (crash-recovery replay of a completed entry, or its blocked siblings —
   * run-sandboxed sets it) or a dedup-cache hit (dedup-check sets it).
   * Execution-effect recorders (provenance) must skip when set — the write
   * they would attribute did not happen now. */
  resultReused?: "journal-replay" | "dedup-cache";

  allowed: boolean;
  msgs: ChatCompletionMessageParam[];
}

// A phase's control-flow signal to the orchestrator, replacing the old
// hidden `ctx.terminated` / `ctx.preBlocked` flags read between phase calls.
//   continue — chain proceeds to the next phase.
//   halt     — phase produced the final tool message (via `terminate`) and
//              the chain stops. The orchestrator decides whether a trailing
//              audit runs (it does only for the dedup-hit position).
//   block    — pre-dispatch chain (security/RBAC/tool-policy) or unknown-tool
//              fired: `ctx.result` is set but no message was pushed. Skips
//              approval + execute; audit still runs so the threat engine +
//              hooks see the block and render its message.
export type PhaseOutcome =
  | { kind: "continue" }
  | { kind: "halt" }
  | { kind: "block" };

/** The outcome of a phase that ended the call: what `terminate` returns. */
export type Halted = Extract<PhaseOutcome, { kind: "halt" }>;

export const CONTINUE: PhaseOutcome = { kind: "continue" };
export const HALT: Halted = { kind: "halt" };
export const BLOCK: PhaseOutcome = { kind: "block" };

export type Phase = (ctx: ToolCallContext) => Promise<PhaseOutcome>;

export function createContext(input: {
  tc: { id: string; name: string; arguments: string };
  toolMap: Map<string, ToolDefinition>;
  security: SecurityLayer;
  toolPolicy?: ToolPolicy;
  threatEngine?: ThreatEngine;
  rbac?: RBACManager;
  callerRole?: Role;
  callContext?: CallContext;
  sessionId?: string;
  runId?: string;
  operationId?: string;
  onEvent?: (event: ServerEvent) => void;
  signal?: AbortSignal;
  priorMessages?: ChatCompletionMessageParam[];
}): ToolCallContext {
  return {
    tc: input.tc,
    toolMap: input.toolMap,
    security: input.security,
    toolPolicy: input.toolPolicy,
    threatEngine: input.threatEngine,
    rbac: input.rbac,
    callerRole: input.callerRole,
    sessionId: input.sessionId,
    runId: input.runId,
    operationId: input.operationId,
    onEvent: input.onEvent,
    signal: input.signal,
    priorMessages: input.priorMessages,
    callContext: input.callContext ?? "api",
    args: {},
    riskLevel: "low",
    approvalContext: "",
    allowed: true,
    msgs: [],
  };
}

// Build the final tool msg, emit tool_end, and return the halt outcome so the
// calling phase short-circuits the chain. `rendered: "raw"` writes content
// verbatim (used by paths that build a human-readable string directly).
// `rendered: "model"` runs the content through renderToolResultForModel for
// ToolResult-shaped values.
export function terminate(
  ctx: ToolCallContext,
  // A refusal is never raw: it goes out as a blocked() result, so the event
  // log, the block record and the model all read it as blocked, not "ok".
  payload:
    | { rendered: "raw"; content: string }
    | { rendered: "model"; result: ToolResult; allowed: boolean },
): Halted {
  if (payload.rendered === "raw") {
    ctx.allowed = true;
    ctx.onEvent?.({ type: "tool_end", toolName: ctx.tc.name, toolCallId: ctx.tc.id, result: payload.content, allowed: true, status: "ok" });
    ctx.msgs.push(toolMessage(ctx.tc.id, ok(payload.content), payload.content));
  } else {
    ctx.allowed = payload.allowed;
    ctx.result = payload.result;
    ctx.onEvent?.({ type: "tool_end", toolName: ctx.tc.name, toolCallId: ctx.tc.id, result: payload.result.content, allowed: payload.allowed, status: statusOf(payload.result), metadata: payload.result.metadata });
    ctx.msgs.push(toolMessage(ctx.tc.id, payload.result));
  }
  return HALT;
}

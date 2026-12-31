/**
 * Canonical-loop v1 types — Issue 01 skeleton.
 *
 * Mirrors PRD §5 glossary and §9 schema. Field names are camelCase in TS;
 * the equivalent snake_case "column" names from the PRD are listed in
 * schema.ts. Everything in this file is additive — no legacy types change.
 */
import type { OpLane, OpStartedByOther } from "../ops/types.js";
import type { ActionPreview, ToolResultStatus } from "../types.js";
import type { SentMessageIds } from "../broker-transport/vendor/message-ids.js";
import type { SentBy } from "../sent-by.js";

// ── Canonical state machine (PRD §10) ─────────────────────────────────────

export type CanonicalState =
  | "queued"
  | "running"
  | "paused"
  | "cancelling"
  | "cancelled"
  | "succeeded"
  | "failed";

export const TERMINAL_CANONICAL_STATES: readonly CanonicalState[] = [
  "succeeded",
  "failed",
  "cancelled",
] as const;

// ── Canonical lane (PRD §14) ──────────────────────────────────────────────
// `OpLane` from ops/types.ts is the legacy 3-value enum. Issue 14 adds
// `"ide"` to OpLane proper. For Issue 01 we accept the legacy values; the
// `"ide"` lane lands when issue 14 wires it through the submission API.
export type CanonicalLane = OpLane | "ide";

// ── Provider-state envelope (PRD §11 / §15) ───────────────────────────────

export interface ProviderStateEnvelope {
  adapterName: string;
  adapterVersion: string;
  providerPayload: unknown;
  /**
   * True when the message view SENT for this turn's request was ephemerally
   * compacted (compact-history.ts). Compaction never persists to op_messages,
   * so this turn's recorded usage reflects the compacted view — NOT the full
   * replay the next turn rebuilds. lastTurnUsage (op-usage.ts) refuses to
   * anchor context sizing on such a turn. Stamped by turn-loop at commit as
   * an EXPLICIT boolean on EVERY committed turn, never by adapters; persisted
   * with the op_turn row so resumed ops keep the refusal across a process
   * restart. Absence is therefore an era marker: the row predates reliable
   * recording (pre-stamp compactions, pre-2026-06-26 observedTools gaps) and
   * is refused as an anchor too.
   */
  viewCompacted?: boolean;
  /**
   * Names how that view was reshaped: where the tool-output stubbing stopped
   * and which summary stood in front (compact-history.ts
   * CompactHistoryResult.viewShape; "" for the op's rows as stored). The next
   * turn's view, built with the same shape, is this one plus the rows appended
   * since, so this turn's usage sizes it. Stamped with viewCompacted. Absent
   * on a reshaped view no later view can be matched to (and on rows from
   * before the stamp): lastTurnUsage refuses those as anchors.
   */
  viewShape?: string;
}

// ── Redirect instruction (PRD §13) ────────────────────────────────────────

export interface RedirectInstruction {
  instructionId: string;
  text: string;
  receivedAt: string;
}

// ── Pending approval (durable signal column) ──────────────────────────────

/**
 * Durable record of an approval card the op is blocked on. Written by the
 * approval manager when an op-scoped "ask" goes out, cleared when the card
 * settles (approve / deny / timeout / superseded / session teardown) or when
 * `opResolveApproval` records a decision for a no-longer-live card
 * (post-restart). The in-process ApprovalManager promise remains the ONLY
 * delivery mechanism — this column is the durable shadow that survives a
 * crash so recovery's re-drive re-ask (recovery.ts) has the prior context.
 * Timeout stays in-process; `requestedAt` (epoch ms) lets a future reader
 * compute expiry without a timer.
 */
export interface PendingApprovalRecord {
  approvalId: string;
  toolName: string;
  toolCallId?: string;
  argsPreview: string;
  context?: string;
  /** The typed preview the live card carried (a shell ask's whole command, a
   *  publish ask's review), so a card rebuilt after a restart shows it too. */
  preview?: ActionPreview;
  /** What the card asked for (tool-execution/standing-asks.ts), and a digest
   *  of the whole call, which `argsPreview` cuts short: a recorded yes is
   *  applied to the same call only, for the reasons this card showed. */
  asks?: import("../tool-execution/owner-yes.js").AskRecord[];
  callDigest?: string;
  requestedAt: number;
  /**
   * Decision recorded while NO in-process card was live (post-restart
   * opResolveApproval). The column is kept — not cleared — so recovery's
   * re-ask reconciliation (approval-manager) can APPLY the decision to the
   * matching re-ask instead of re-prompting; consumption clears the column.
   * An expired never-consumed resolution is settled as timeout by the
   * recovery hygiene sweep. A card with a resolution is not answerable and
   * must not be surfaced by rediscovery APIs.
   */
  resolution?: { approved: boolean; resolvedAt: number };
}

// ── Additive Op fields (PRD §9 ops columns) ───────────────────────────────
// Sub-object on `Op` so legacy consumers ignore it and the canonical-loop
// has one place to read/write its own concerns.

export interface CanonicalOpFields {
  state?: CanonicalState;
  flagValue?: boolean;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  /** Monotonic fencing identity. Release clears ownership but never this value. */
  leaseGeneration?: number;
  pauseRequestedAt?: string | null;
  cancelRequestedAt?: string | null;
  redirectInstruction?: RedirectInstruction | null;
  redirectReceivedAt?: string | null;
  /** Bounded durable dedupe keys for transport-originated redirects. */
  redirectIngressKeys?: string[];
  pendingApproval?: PendingApprovalRecord | null;
  /** Someone other than the owner put words into the op while it ran (a
   * message or redirect to an agent run, control-api-messaged-by.ts): the
   * op is theirs from then on, as if they had started it (ops/op-starter.ts).
   * The first sender stays; nothing clears it. */
  messagedBy?: OpStartedByOther;
  currentTurnIdx?: number | null;
  currentCheckpointId?: string | null;
  sessionId?: string | null;
  suspension?: {
    reason: "blocked" | "stalled" | "interrupted" | "user-paused";
    detail: string;
    suspendedAt: string;
  } | null;
  /** Durable backoff gate for a retryable adapter report. The op remains
   * queued while this timestamp is in the future, so process restart resumes
   * the same retry instead of losing an in-memory timer. */
  retryNotBefore?: string | null;
  /** The provider outage this op is waiting out (turn-loop/provider-recovery-
   * ladder.ts): the wait it is on, of how many, the time waited so far, and
   * the failure's category ("connection" when the internet itself is down;
   * `of` is 0 when the waits are not counted out). Durable, so a restart mid-wait resumes the same
   * count; cleared by the next turn that gets past the model call. */
  providerWait?: { attempt: number; of: number; waitedMs: number; reason: string } | null;
  /** The earlier worker this op waits for before it can launch
   * (execution-owner-wait.ts): since when, and until when at the latest if
   * that worker stays silent (null while it still reports). Cleared when the
   * op runs. */
  ownerWait?: { since: string; until: string | null } | null;
  /** Durable unattended runtime failover state. Exact identities are
   * content-free and bind every transition to one signed runtime target. */
  runtimeFailover?: RuntimeFailoverState;
  /** Durable scheduler-to-backend placement. Absence is the legacy
   * in-process shape; the scheduler stamps it before the first backend start. */
  executionPlacement?: ExecutionPlacement;
}

export interface RuntimeFailoverState {
  schemaVersion: 1;
  phase: "cooldown" | "waiting";
  currentTargetIdentity: string;
  candidateTargetIdentity: string | null;
  attemptedTargetIdentities: string[];
  normalizedFailure: string;
  retryNotBefore: string;
  revision: number;
  /** Bounded exact-target attempt outcomes. These receipts contain hashes and
   * routing facts only; candidate scoring still re-runs every live U5 gate. */
  feedback?: RuntimeRoutingFeedback[];
}

export interface RuntimeRoutingFeedback {
  schemaVersion: 1;
  routingIdentity: string;
  compatibilityKey: string;
  outcome: "success" | "failure";
  recordedAt: number;
}

export type ExecutionPlacementDisposition = "ready" | "waiting";

export interface ExecutionPlacement {
  schemaVersion: 1;
  backendId: string;
  targetId: string;
  disposition: ExecutionPlacementDisposition;
  /** Exact backend-issued token required to wake a waiting placement. */
  wakeToken: string | null;
  wakeRequestedAt: string | null;
  /** Monotonic metadata fence. Every accepted wake advances it. */
  revision: number;
}

// ── op_turns row (PRD §11) ────────────────────────────────────────────────

export interface OpTurnRow {
  opId: string;
  turnIdx: number;
  providerState: ProviderStateEnvelope;
  toolCallSummary: ToolCallSummary[];
  /**
   * Tools the PROVIDER executed out of band (the Anthropic CLI/MCP path,
   * where Claude runs LAX tools inside the `claude` subprocess and surfaces
   * them only as `mcp_activity`). Recorded for op-category telemetry ONLY.
   * Kept SEPARATE from `toolCallSummary` on purpose: the middleware
   * `toolsCalledThisOp` / `committingToolsThisOp` tallies read toolCallSummary,
   * and an out-of-band tool must not perturb their gating. Names may carry an
   * `mcp__<server>__` prefix — callers normalize at read time, not here.
   */
  observedTools?: string[];
  terminalReason: "done" | "error" | "cancelled" | null;
  redirectConsumed: boolean;
  createdAt: string;
  /**
   * Wall-clock spent inside `adapter.runTurn` (model thinking + provider
   * round-trip). Excludes tool dispatch and post-turn commit work.
   * Soak telemetry sums across rounds for the per-op `modelMs` column.
   */
  modelMs?: number;
  /**
   * Wall-clock spent inside `dispatchTools` (sum of every tool's
   * dispatch duration this turn). Soak telemetry sums across rounds.
   */
  toolDispatchMs?: number;
  /** The reply on this turn was stopped so a waiting user message could be
   *  read (TurnResult.cutOffByUser). Stored so a run resumed after a restart
   *  still knows the model had not finished here (turn-loop/interrupted-work.ts). */
  cutOffByUser?: true;
  /** A strategy pivot selected from this turn's completed tool results.
   *  Stored in the turn row so a crash after commit cannot lose the next-turn
   *  instruction. Materialization into op_messages is idempotent. */
  nextTurnPivot?: {
    message: string;
    /** The middleware that authored the pivot. loop-detection, mid-turn-stale
     *  and strategy-pivot all produce pivot nudges, so recovery cannot infer it
     *  from the mechanism; absent only on rows committed before this field. */
    firedBy?: string;
    metadata: {
      strategyPivot: {
        pattern: string;
        strategyId: string;
        epoch: number;
      };
    };
  };
}

/**
 * Dispatch-boundary status — the tool-result envelope's flavor as recorded by
 * the canonical dispatcher, plus "cancelled" (op-cancel bookkeeping, never
 * produced by the envelope itself). Derived from ToolResultStatus so the
 * 6-state envelope (src/types.ts) stays the single source of truth; "running"
 * is excluded because the boundary maps it to "ok" (the START succeeded —
 * committedWork semantics, see chat-tool-dispatcher.ts).
 */
export type ToolDispatchStatus = Exclude<ToolResultStatus, "running"> | "cancelled";
export const TOOL_DISPATCH_STATUSES: readonly ToolDispatchStatus[] = ["ok", "error", "blocked", "declined", "timeout", "cancelled"];

/**
 * True for the statuses that meant "error" before the boundary carried the
 * envelope flavor (error | blocked | declined | timeout). Failure-side
 * consumers that used to string-match "error" key on this instead, so the
 * widened union cannot silently flip their ok-vs-failure decisions.
 * "cancelled" is deliberately NOT a failure here — it never was one.
 */
export function isDispatchFailure(status: string | undefined): boolean {
  return status === "error" || status === "blocked" || status === "declined" || status === "timeout";
}

export interface ToolCallSummary {
  tool: string;
  argsHash: string;
  resultStatus: ToolDispatchStatus;
  durationMs: number;
  /** Did this specific call commit (non-idempotent, user-visible)? Recorded at
   *  dispatch time because that is the only place the args exist — the row
   *  keeps `argsHash`, not the args, so a `pdf` read and a `pdf create` are
   *  otherwise indistinguishable to every op-level "did this op do work?"
   *  check. OPTIONAL and must stay so: every op turn already on disk was
   *  written without it, and readOpTurns parses those rows. Consumers MUST
   *  fall back to isCommittingTool(tool) when it is undefined. */
  committing?: boolean;
}

// ── op_messages row (PRD §9) ──────────────────────────────────────────────

export type CanonicalMessageRole =
  | "system"
  | "user"
  | "assistant"
  | "tool_result"
  | "control";

export interface OpMessageRow {
  messageId: string;
  opId: string;
  turnIdx: number;
  seqInTurn: number;
  role: CanonicalMessageRole;
  content: unknown;
  createdAt: string;
  /** The ids the user's message was sent under. Beside `content`, which is what
   *  the model is shown: buildTurnInput copies the row's fields by name and
   *  leaves this one out, for every provider. */
  sentIds?: SentMessageIds;
  /** Who wrote this user row (sent-by.ts). Beside `content` for the same reason
   *  as `sentIds`. */
  sentBy?: SentBy;
  /** The app wrote this assistant row, or part of it (harness-rows.ts
   *  markAppWritten). Beside `content` for the same reason as `sentIds`. */
  appWritten?: true;
}

// ── op_events row (PRD §12) ───────────────────────────────────────────────
// Locked v1 event-type enum.

export type CanonicalEventType =
  | "state_changed"
  | "turn_started"
  | "turn_committed"
  | "iteration_checkpoint"
  | "tool_started"
  | "tool_finished"
  | "message_appended"
  | "redirect_received"
  | "redirect_applied"
  | "pause_requested"
  | "resume_requested"
  | "approval_requested"
  | "approval_resolved"
  | "cancel_requested"
  | "lease_acquired"
  | "lease_lost"
  | "error"
  // Post-v1 additions. A name added here MUST also be added to store.ts
  // `EVENT_TYPES` and process-relay-contract.ts `CANONICAL_EVENT_TYPES`:
  // `Set<CanonicalEventType>` accepts a subset, so an omission there compiles
  // clean and then silently drops the row on read. `event-vocabulary.test.ts`
  // fails when the three lists disagree.
  | "middleware_fired";

export interface CanonicalEvent {
  opId: string;
  seq: number;
  type: CanonicalEventType;
  ts: string;
  body: Record<string, unknown> | null;
}

/** An `error` event's body. `message` is the owner's to read. `othersMessage`
 *  is what anyone else is told in its place (public/others-words.ts). */
export interface ErrorEventBody extends Record<string, unknown> {
  code: string;
  message: string;
  retryable?: boolean;
  userMessage?: string;
  othersMessage: string;
  /** The step it ended is tried again: the chat shows the error that says so, not this one. */
  retried?: true;
}

// ── State-changed event body shape ────────────────────────────────────────

export interface StateChangedBody extends Record<string, unknown> {
  from: CanonicalState | null;
  to: CanonicalState;
  reason: string;
}

// ── Middleware-fired event body shape ─────────────────────────────────────

/**
 * WHAT a guard's verdict did to the op. `name` says which guard spoke and
 * `reason` says why, but without this every fire reads alike: "did this guard
 * nudge the model or end the op?" is the first question a retirement review
 * asks and, until now, the event could not answer it.
 *
 * The vocabulary is closed on purpose — a fire count is only comparable if the
 * shapes are. `turn-loop/guard-fire.ts` carries the authoritative ledger of
 * which code path mints each one.
 */
export type GuardOutcome =
  /** A synthetic user-role nudge that actually reached `op_messages`. */
  | "nudge"
  /** The turn ended on the guard's error bubble. */
  | "abort"
  /** The op was parked for an autonomous lane to resume. */
  | "suspend"
  /** The guard edited the model's tool call instead of speaking. */
  | "rewrite"
  /** A completion gate let the turn END but authored its closing words. */
  | "honest-terminal"
  /** A completion gate VETOED the terminal and drove another turn WITHOUT
   *  saying anything — the model reads no new message and is told nothing.
   *  A gate that re-opens by nudging files under `nudge` instead: there the
   *  landed effect is the message, and the re-open is how it gets read. */
  | "reopen"
  /** The guard fixed the ENVIRONMENT rather than steering the model — an act
   *  outside the conversation entirely, so unlike `rewrite` the model's turn
   *  is untouched. Counted only where the repair LANDED; an attempt that
   *  failed leaves the guarantee unmet and is not a repair. */
  | "repair"
  /** The guard held a real adverse verdict, ran out of budget for it, and let
   *  the turn stand anyway — dropping evidence it had already collected. The
   *  turn ends as the model wrote it, so this is not an `abort`; it is the
   *  guard declining to act on what it found. */
  | "gave-up";

export interface MiddlewareFiredBody extends Record<string, unknown> {
  name: string;
  reason: string;
  outcome: GuardOutcome;
  turnIdx: number;
}

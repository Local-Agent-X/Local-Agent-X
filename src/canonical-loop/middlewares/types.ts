/**
 * Canonical-loop middleware contract.
 *
 * Mirrors `src/agent-loop/types.ts:LoopMiddleware` but in canonical terms:
 *
 *   - Legacy "iteration" inside one turn → canonical "turn" inside one op.
 *   - Legacy `toolsCalledThisTurn` (set, across iters) → canonical
 *     `toolsCalledThisOp` (set, across turns).
 *   - Legacy nudge: pushes a user message and short-circuits the iteration
 *     loop. Canonical nudge: appends a user op_message and forces the worker
 *     to drive another turn even when the adapter said `terminalReason=done`.
 *   - Legacy abort: returns a terminal AgentTurn. Canonical abort: marks the
 *     turn-result with a `middlewareAbort` directive so the worker exits the
 *     drive loop and the op transitions to failed.
 *
 * Hook points fire in the same order as agent-loop:
 *
 *   beforeTurn       — top of driveTurn, before adapter.runTurn
 *   afterModelCall   — after adapter.runTurn, before tool dispatch
 *   afterToolExecution — after tool dispatch, before commitTurn
 *
 * Per-op state for middlewares that need to remember things across turns
 * (loop-detection, post-commit, action-claim FIRED flag, etc.) lives in the
 * registry in `state.ts` keyed by opId. Cleared on op-terminal.
 */
import type { Op } from "../../ops/types.js";
import type { ServerEvent, ToolBlockRecord } from "../../types.js";
import type { CanonicalMessage, ToolCall, ToolDescriptor } from "../contract-types.js";
import type { ToolDispatchStatus } from "../types.js";
import { ANSWER_ONLY_OP_TYPES, OP_TYPE } from "../../ops/op-types.js";

export interface NudgeMetadata {
  strategyPivot?: {
    pattern: string;
    strategyId: string;
    epoch: number;
  };
}

/**
 * Lightweight, provider-agnostic representation of one tool result a turn's
 * dispatch produced. Used by afterToolExecution hooks to scan output text
 * (dead-end / post-commit detection).
 */
export interface CanonicalToolResultView {
  toolName: string;
  toolCallId: string;
  /** Best-effort string projection of the tool result for regex inspection. */
  content: string;
  /** Dispatch outcome from toolCallSummary — lets middlewares key on real
   *  failures instead of sniffing error-shaped text. Carries the envelope
   *  flavor (blocked/declined/timeout are distinct from error); middlewares
   *  that only care ok-vs-failure use isDispatchFailure from ../types.js. */
  status?: ToolDispatchStatus;
  /** The block record when the call was blocked (tool-execution/tool-message-carry.ts):
   *  structured layer and `deferredTo`, for guards that must not parse wording. */
  block?: ToolBlockRecord;
  /** The result's metadata as the tool message carried it (`exit_code`,
   *  `duration_ms`, …), for guards that must not parse the header. Absent on a
   *  result that had none. */
  metadata?: Record<string, unknown>;
}

/**
 * What each middleware sees. Mutable in places where legacy middlewares
 * mutate ctx (toolsCalledThisOp grows as tool calls accrue across phases).
 *
 * ADDING A REQUIRED FIELD HERE: also give it a default in
 * `ctx.test-helper.ts:makeCanonicalLoopContext`. Every test fixture builds its
 * context through that factory precisely so `tsc` fails in ONE place instead of
 * ~30 hand-built literals failing silently at runtime — the literals used
 * `as unknown as CanonicalLoopContext`, which lets TypeScript accept a context
 * missing the field and hands the first middleware that reads it a
 * `Cannot read properties of undefined`.
 */
export interface CanonicalLoopContext {
  op: Op;
  turnIdx: number;
  /** The FIRST user row in op_messages, falling back to op.task.
   *
   *  ⚠️ NOT reliably "the message that opened this op". `seed-messages.ts`
   *  seeds the whole prior conversation as user rows and appends the current
   *  message LAST, so on any op after the session's opening line this holds an
   *  OLDER message. Verified on op_chat_turn_690ce6c3cd1b4394: op.task = "Hi",
   *  first user row = "Yo".
   *
   *  NO middleware reads this any more. The ten that did (app-design-guard,
   *  broad-sweep-nudge, browser-handoff, cleanup-verify, codebase-advice,
   *  instruction-ledger, office-theme-guard, premature-completion,
   *  refute-completion, verify-gate) were migrated to `currentUserMessage`, and
   *  `current-user-message.contract.test.ts` fails by file name on any new
   *  `.userMessage` read in this directory. The field itself stays populated
   *  (host.ts) for external readers; it is NOT the op's request. */
  userMessage: string;
  /** The message that actually OPENED this op — `op.task`.
   *
   *  Source justification: both interactive op-creation sites set `task` to the
   *  verbatim current user message and never mutate it —
   *  `chat-runner/create-op.ts:70` (`task: ctx.message`) and
   *  `agent-runner/run.ts:83` (`task: args.userMessage`, the voice_turn path).
   *  The LAST user op_message row was rejected as the source because that row
   *  is not necessarily the user's: `turn-loop/nudges.ts:45` appends middleware
   *  nudges with `role: "user"` and `turn-loop/inject-drain.ts:57` appends
   *  mid-turn injects the same way, so "last user row" drifts to harness text
   *  mid-op. `op.task` is fixed at op creation and cannot drift. */
  currentUserMessage: string;
  /** Provider key — "anthropic" | "codex" | "openai" | "xai" | "gemini" |
   *  "local" | "ollama-cloud" | "custom". Read from
   *  contextPack.preferredProvider with a safe fallback. */
  provider: string;
  /** Model id (used by loop-detection tiering). */
  model: string;

  /** Adapter tools advertised to the model on this turn. */
  tools: ToolDescriptor[];
  /** Set view of tool names — convenience for "is build_app available". */
  toolNames: Set<string>;

  // ── This turn's outputs (populated by turn-loop in phase order) ──
  /** Assistant visible text emitted by the adapter this turn. */
  assistantContent: string;
  /** Tool calls this turn requested. */
  toolCalls: ToolCall[];
  /** Tool results this turn produced (after dispatch). Populated before
   *  afterToolExecution fires. */
  toolResults: CanonicalToolResultView[];
  /** True when the adapter reported reasoning/thinking progress this turn —
   *  a `heartbeat` adapter_report, which openai-compat and gemini-native emit
   *  per chain-of-thought delta (see adapter-contract.ts). Set by turn-loop
   *  for afterModelCall; undefined in phases/paths that don't observe the
   *  model call. Lets the empty-turn handling route a reasoning-burn turn to
   *  "reasoning-only" instead of "empty-response". */
  hasReasoning?: boolean;
  /** The model ended its turn itself (provider stop = end_turn / stop) — set
   *  for afterModelCall. A turn it ended with no tool calls continues only if
   *  something reopens it; undefined where the phase does not observe it. */
  modelEnded?: boolean;
  /** Provider-reported output tokens for THIS turn, read from
   *  providerState.providerPayload.usageOutputTokens (the same key
   *  op-usage.ts aggregates; all four adapters record it). undefined when
   *  the adapter surfaced no usage. */
  completionTokens?: number;

  // ── Cross-turn (op-level) tallies — built by host from op_turns ──
  // Contains only tools whose prior-turn toolCallSummary recorded
  // resultStatus === "ok". Failed/cancelled attempts are not included —
  // a failed spawn is not proof that a worker exists.
  toolsCalledThisOp: Set<string>;
  // Two committing tallies, built in ONE op_turns walk by host.ts. They answer
  // DIFFERENT questions and neither is a subset of the other. Read the one
  // whose question you are asking; never substitute.
  /** RAW name-only tally (isCommittingTool), task_* ledger included.
   *
   *  NOT a superset of the set below and not a subset of it either: the
   *  name-only layer is blind to the arg-aware tools, so
   *  `{tool:"pdf", committing:true}` is present there and ABSENT here, while
   *  `task_create` is present here and absent there. Never shortcut on it —
   *  `raw.size === 0` does not mean "this op committed nothing", it means
   *  "nothing whose NAME alone proves it commits".
   *
   *  Readers, all three deliberate:
   *    - mid-turn-stale's abort brake. Name-only ON PURPOSE: the arg-aware
   *      verdict credits `browser` from a regex over button text, and a
   *      left-nav "Purchase Orders" click was measured disarming the brake for
   *      whole interactive ops. See the comment at that call site — it carries
   *      the counts and the known gap this choice accepts.
   *    - open-steps' interactiveBuildPlanSeed, which only asks whether an
   *      EDIT_TOOLS name is present — a question both sets answer identically. */
  committingToolsThisOp: Set<string>;
  /** PROGRESS / COMPLETION-GATE tally — "did this op do work on the USER'S
   *  request?". The ARG-AWARE verdict (rowCommittedWork, so a `browser`
   *  checkout click, a `pdf create` and an `http_request` POST all count where
   *  the name-only tally sees nothing) MINUS the task_* ledger: a gate that
   *  forces another turn because steps are open must not cite the task_create
   *  calls that opened them as the evidence that work is owed. Read by
   *  open-steps, premature-completion, refute-completion and the post-turn
   *  detectors — they read this field and must never re-read op_turns for it
   *  (see host.ts on why that multiplies). */
  substantiveCommittingToolsThisOp: Set<string>;
  /** How many calls landed substantive work this op (the rows behind the set
   *  above). A set of tool names cannot say whether NEW work happened since a
   *  given moment; a second write has the same name as the first. */
  substantiveCommitCountThisOp: number;
  /** How many of those calls landed after the op last handed work to another
   *  run (an ok call of a `delegation`-tagged tool: agent_spawn, op_submit),
   *  the hand-off itself not counted. Null when this op handed none off. Above
   *  zero, the op started a worker and then went on with work of its own, so
   *  a worker still running does not mean the op is waiting on it. */
  ownCommitsSinceHandOff: number | null;
  /** Every tool the op has ATTEMPTED across turns — incl. ones that errored or
   *  were cancelled. The counterpart to the ok-only set above: a browser that
   *  crashed mid-op is absent from toolsCalledThisOp but present here, which is
   *  exactly the "tool failed, then the model punted" give-up the handoff gate
   *  must still catch. Use this for "did the op TRY X", not "did X succeed". */
  attemptedToolsThisOp: Set<string>;
  /** Per-turn evidence counts, oldest first. Maintained across turns. */
  evidenceHistory: number[];

  /** Forwarder for stream / stopped / etc. events. Lets middlewares put a
   *  visible note in chat when they fire (mirrors agent-loop ctx.req.onEvent
   *  behavior). May be undefined for headless ops (cron, sub-agent). */
  onEvent?: (event: ServerEvent) => void;
}

/**
 * True for autonomous worker runs (agent_spawn / build / background), false for
 * interactive chat + voice turns. The worker-progress middlewares
 * (premature-completion, mid-turn-stale) gate on this:
 * their commit/act/abort nudges are meant to push a STALLING WORKER. On an
 * interactive turn there's nothing to commit, so the model verbalizes its
 * compliance ("No commit tool applies here…", "Exact blocker: …") — which leaks
 * into the reply and gets spoken aloud in voice. `lane` is the canonical
 * interactive-vs-worker split; chat_turn and voice_turn are both "interactive".
 */
export function isWorkerOp(ctx: CanonicalLoopContext): boolean {
  return ctx.op.lane !== "interactive";
}

/**
 * True for a worker whose product is something it makes (a file, a change, a
 * commit): the ops the push-to-produce middlewares (premature-completion,
 * open-steps, deliverable-first) exist for. False for an answer-only check
 * (ANSWER_ONLY_OP_TYPES), which runs on a worker lane but ends, by design,
 * with a verdict and nothing written.
 */
export function producesWork(ctx: CanonicalLoopContext): boolean {
  return !ANSWER_ONLY_OP_TYPES.has(ctx.op.type);
}

/**
 * Op types whose task text is a harness-authored synthetic context and never a
 * user instruction. `app_build`'s turn-0 message is the per-build context the
 * harness composes ("you must NOT edit core LAX", "leave the locked baseline
 * alone", "do NOT recreate the skeleton"). Matches build-app.ts's
 * OP_TYPE.appBuild (ops/op-types.ts, a leaf, so no middlewares -> build-app
 * import cycle).
 */
const SYNTHETIC_CONTEXT_OP_TYPES: ReadonlySet<string> = new Set([OP_TYPE.appBuild]);

/**
 * True when this op's task text was composed by the HARNESS, false when a human
 * typed it. Ask this before reading `op.task` / `ctx.currentUserMessage` as the
 * user's own words — constraint extraction, intent inference, "the user asked
 * for X" claims.
 *
 * TWO signals, both load-bearing:
 *   - `op.taskProvenance === "harness"` is the canonical stamp
 *     (`src/ops/types.ts:247`; absent = user-authored). Being per-op it catches
 *     what op type cannot: an auto-build chunk worker runs as `agent_spawn`,
 *     the same op type a user-delegated worker runs as.
 *   - `SYNTHETIC_CONTEXT_OP_TYPES` covers `app_build`, whose whole class is
 *     synthetic and which PREDATES the provenance field — those ops carry no
 *     stamp, so dropping the set would silently start reading build context as
 *     user prose.
 *
 * NOT `isWorkerOp`. That predicate above answers a DIFFERENT question — which
 * lane the op runs in, interactive vs autonomous worker — and the two are
 * independent, so they must never be conflated: an `agent_spawn` the user
 * started themselves is a worker op whose task text is HUMAN-authored
 * (`isWorkerOp` true, `isHarnessAuthoredTask` false). One another AGENT
 * delegated carries taskProvenance "agent" instead (ops/delegation.ts). Substituting one for the other either muzzles
 * a user's real instructions or reads harness prose as if the user had said it
 * — the 2026-07-22 Merchhelm preflight brick, where a chunk preamble's "Never
 * touch paths outside it" extracted as a blanket workspace-write ban.
 */
export function isHarnessAuthoredTask(ctx: CanonicalLoopContext): boolean {
  return SYNTHETIC_CONTEXT_OP_TYPES.has(ctx.op.type) || ctx.op.taskProvenance === "harness";
}

export type CanonicalMiddlewareResult =
  | { kind: "continue" }
  | { kind: "nudge"; message: string; next: import("../../harness-text.js").NoteLeadsTo; reason: string; metadata?: NudgeMetadata; skipToolDispatch?: boolean }
  | { kind: "abort"; reason: string; message?: string }
  | { kind: "suspend"; reason: string; message: string }
  | { kind: "retry-iteration"; reason?: string };

export interface CanonicalMiddleware {
  readonly name: string;
  /** Optional predicate — middleware is skipped when false. */
  when?(ctx: CanonicalLoopContext): boolean;
  beforeTurn?(ctx: CanonicalLoopContext):
    | CanonicalMiddlewareResult
    | Promise<CanonicalMiddlewareResult>;
  afterModelCall?(ctx: CanonicalLoopContext):
    | CanonicalMiddlewareResult
    | Promise<CanonicalMiddlewareResult>;
  afterToolExecution?(ctx: CanonicalLoopContext):
    | CanonicalMiddlewareResult
    | Promise<CanonicalMiddlewareResult>;
}

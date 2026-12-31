/**
 * Canonical-loop adapter contract — locked at v1 (PRD §15).
 *
 * Type-only file — NO runtime behavior, NO imports of canonical-loop runtime
 * code. The contract is what every adapter (Anthropic, Codex, build_app,
 * IDE, the FakeAdapter test fixture) implements. Codex (v1.1) must pass the
 * conformance suite against this contract without contract changes.
 *
 * Snake-case ↔ camelCase: PRD §15 prose uses snake_case (op_id, turn_idx);
 * TS keeps camelCase. The literal `kind` strings on AdapterReport ARE the
 * protocol values and stay snake_case as PRD specifies.
 *
 * The term `adapter_report` (NOT `adapter_signal`) is mandatory per PRD §5.
 */
import type {
  CanonicalMessage,
  ProviderStateEnvelope,
  RedirectInstruction,
  ToolCall,
  ToolDescriptor,
} from "./contract-types.js";
import type { ProviderErrorFields } from "../provider-error.js";

// Re-export the value-shape types so adapter authors can pull everything
// from a single import surface.
export type {
  CanonicalMessage,
  ProviderStateEnvelope,
  RedirectInstruction,
  ToolCall,
  ToolDescriptor,
} from "./contract-types.js";

// ── Adapter interface (PRD §15) ───────────────────────────────────────────

export interface Adapter {
  readonly name: string;
  readonly version: string;
  runTurn(input: TurnInput, report: (r: AdapterReport) => void): Promise<TurnResult>;
  /**
   * Cancel the in-flight turn. Optional `reason` propagates through the
   * adapter's AbortController so transports can implement reason-aware
   * cleanup (e.g. warm-pool kills the CLI process when reason matches
   * `/idle|stalled|stop/`, but drains gracefully on routine cleanup).
   * Adapters that don't honor reason are still spec-compliant — the
   * argument is informational only.
   */
  abort(reason?: unknown): Promise<void>;
}

export interface TurnInput {
  opId: string;
  turnIdx: number;
  messages: CanonicalMessage[];
  pendingRedirect?: RedirectInstruction;
  providerState?: ProviderStateEnvelope;
  tools: ToolDescriptor[];
  /**
   * Present ("mechanical") when this step is a mechanical continuation:
   * turn > 0 and the trailing tool_result batch is all-successful
   * file-mechanics tools (see canonical-loop/step-effort.ts, which is the
   * single classifier). Additive v1 metadata — ABSENT means standard, i.e.
   * exactly today's behavior. Adapters MAY down-shift reasoning effort on
   * it and must NEVER up-shift; adapters that ignore it are unchanged.
   */
  stepEffortHint?: "mechanical";
  /**
   * True when `messages` is an ephemerally COMPACTED view of op_messages
   * (compact-history.ts swapped older turns for a summary). Additive v1
   * metadata: adapters ignore it; turn-loop copies it onto the committed
   * provider_state so context sizing never anchors on a compacted turn's
   * usage (its token counts describe the summary view, not the full replay).
   */
  viewCompacted?: boolean;
  /** The shape of that view (ProviderStateEnvelope.viewShape), stamped with
   *  viewCompacted. Adapters ignore it. */
  viewShape?: string;
  /**
   * How many rows at the TAIL of the request the adapter builds are sent on
   * this turn only, and are therefore gone from the next one. Today that is
   * the pendingRedirect row (0 or 1; see build-input.ts).
   *
   * Adapters whose provider supports a conversation-prefix cache breakpoint
   * must place it BELOW this tail
   * otherwise the cached block contains volatile bytes, the prefix diverges
   * every turn, and the whole conversation is re-written to cache (1.25x) and
   * never read back (0.1x). Additive v1 metadata: ABSENT / 0 means "the last
   * message is stable", i.e. exactly the pre-existing behavior.
   */
  ephemeralTailMessages?: number;
  /**
   * The messageIds of rows where the view's history is settled, oldest first
   * (turn-loop/settled-rows.ts): everything up to each one is sent again
   * byte-identical by later requests, whatever the view does to the rows
   * after it. A provider that caches by explicit breakpoints can only read
   * back what an earlier request marked, and only looks a short way behind a
   * mark, so an adapter for one places a conversation breakpoint on each of
   * the last two: the earlier is where an earlier request wrote, the later
   * is where the next one will read. Providers that cache by prefix on
   * their own need nothing and ignore it. Absent: nothing settled this turn.
   */
  cacheFrontierMessageIds?: string[];
}

export type AdapterReport =
  | { kind: "stream_chunk"; body: unknown }
  /**
   * A chunk of the model's chain-of-thought. Normalized across providers
   * (Grok `delta.reasoning`, DeepSeek `reasoning_content`, Anthropic
   * thinking blocks) into one report kind so the loop publishes a single
   * canonical `reasoning` ServerEvent regardless of provider. The orchestrator
   * resets its idle watchdog on every report, so streaming reasoning also keeps
   * a long think-only turn (grok-4 family, o-series) from being killed as
   * "stalled". Consumers that only care about visible answer text ignore it.
   */
  | { kind: "reasoning_chunk"; delta: string }
  /**
   * Liveness ping with no UI payload. Emitted while the adapter is making
   * progress the user shouldn't see and that isn't reasoning either — the
   * orchestrator resets its idle watchdog on every report, so this keeps a
   * quiet stretch from reading as a stall. `writing`: the tool whose call the
   * model is streaming the arguments of (a long file write is minutes of
   * these and nothing else); the loop passes that on, a few seconds apart, so
   * whoever watches the op sees it alive (turn-loop/model-call.ts). `silent`:
   * the call is alive but the model has produced nothing, so it says nothing
   * about reasoning (openai-compat/local-liveness.ts).
   */
  | { kind: "heartbeat"; writing?: string; silent?: true }
  /**
   * Emitted when an adapter post-processes its already-streamed text and
   * needs the UI to retract part of it. Used by openai-compat after the
   * tool-call-text-extractor synthesizes a tool call from JSON the model
   * emitted as content — the JSON was already streamed to the client; the
   * client should remove it from the rendered bubble.
   *
   * `replacementText` is the cleaned text the bubble should display
   * instead of whatever it currently shows. Clients that don't handle
   * this event leave the dirty stream rendered (graceful degradation).
   */
  | { kind: "stream_redact"; replacementText: string }
  | { kind: "tool_call_requested"; call: ToolCall }
  /**
   * Emitted when the PROVIDER ran a tool itself, out of band — chiefly the
   * Anthropic CLI/OAuth path, where tools execute inside the `claude`
   * subprocess via MCP and surface to us only as `mcp_activity`. Unlike
   * `tool_call_requested` (which the loop dispatches), a `tool_observed`
   * tool has ALREADY run; the loop just records its NAME for op-category
   * telemetry and does NOT dispatch it.
   *
   * `tool` is the tool name; callers normalize any `mcp__<server>__` prefix
   * downstream, not here. Consumers that don't handle this kind ignore it
   * (graceful degradation), same as `heartbeat`.
   *
   * `arguments` is what the provider ran it with, as JSON, where its wire
   * says (a provider's web search: what it searched for), for the chat's
   * record of the search (turn-loop/provider-search-record.ts).
   */
  | { kind: "tool_observed"; tool: string; arguments?: string }
  | { kind: "message_finalized"; message: CanonicalMessage }
  /**
   * The provider refused or dropped the request before any output and the
   * adapter is about to re-send it (adapters/transport-retry.ts): `attempt` of
   * `of`, after `waitMs`, for `reason` (the failure's category). A status, not
   * content: the loop shows it as one and nothing about the turn changes.
   * Consumers that don't handle it ignore it, same as `heartbeat`. `repair`:
   * the request was changed before this send (its images; image-repair/),
   * in a sentence for the user.
   */
  | { kind: "retry_notice"; attempt: number; of: number; waitMs: number; reason: string; repair?: string }
  /** `statusCode`, `retryAfterMs`, `providerCode`: what the provider's reply
   *  said, carried from the transport's error event where it had them. */
  | ({ kind: "error"; code: string; message: string; retryable: boolean } & ProviderErrorFields);

/**
 * Error `code` for a request an adapter measured as too big for the model's
 * window and refused to send. The loop answers it with forced compaction and a
 * retry — the same recovery a provider's own over-window rejection gets.
 *
 * It must be recognized by CODE. Recovery used to be routed only by matching
 * the provider's error prose, and the adapter's own refusal ("Request needs
 * ~65,721 tokens but … is running with a 65,536-token context window") matched
 * none of those patterns, so the one component that knew the overflow exactly
 * ended the op instead of compacting it (op-outcomes, muse, 2026-09-16).
 */
export const CONTEXT_WINDOW_EXCEEDED_CODE = "context_window_exceeded";

export interface TurnResult {
  providerState: ProviderStateEnvelope;
  terminalReason?: "done" | "error";
  /**
   * The model's REAL terminal signal for this turn, normalized from the
   * provider's stop_reason / finish_reason (see `adapters/model-stop.ts`).
   * Distinct from `terminalReason`, which the adapter infers from turn SHAPE
   * (no tool calls + no error → done).
   *
   *   - "ended"    → the model declared the turn complete. `decide-outcome`
   *                  trusts this to terminate even a non-silent tool turn in
   *                  ONE pass, instead of driving an inferred wrap-up.
   *   - "continue" → the model wants more (tool_use / tool_calls) or was cut
   *                  off (max_tokens) — not a clean completion.
   *   - undefined  → this path/turn didn't surface a stop reason; the loop
   *                  falls back to its shape heuristics (the backstop).
   *
   * Adapters set this from the provider stop they already capture; absence is
   * always safe (the shape inference still terminates the turn).
   */
  modelStop?: "ended" | "continue";
  /**
   * Set when the adapter stopped the stream because the user sent a message
   * mid-turn (the inject interrupt). `thinking` is the reasoning the model had
   * streamed before the cut: no provider can replay a half-finished reasoning
   * block, so without this the next call starts its thinking from nothing
   * (inject-drain.ts hands it back beside the user's message). Absent when the
   * stream was not cut by the user; empty `thinking` when it was and had
   * streamed no reasoning.
   */
  cutOffByUser?: { thinking: string };
  /**
   * What this turn sent and what came back, for replay and eval. The adapter
   * only BUILDS it; the store persists it beside the turn record as
   * `op-turns/<idx>.trace.json.gz` (see turn-trace-store.ts). Built by the
   * openai-compat adapter and the hosted ones (Anthropic, Codex, Gemini);
   * absent on turns that never reached the wire.
   */
  trace?: TurnTrace;
}

/** One model request as composed by the adapter, and the model's answer as
 *  received — before tool-call extraction, scrubbing, or the length-stop
 *  reasoning promotion touched it. */
export interface TurnTrace {
  model: string;
  baseURL?: string;
  request: {
    systemPrompt: string;
    /** Transport-shaped history exactly as handed to the client. */
    messages: unknown[];
    tools: Array<{ name: string; description?: string; parameters?: unknown }>;
    temperature?: number;
    maxTokens?: number;
    reasoningEffort?: string;
    /** Why reasoningEffort is what it is: the profile's thinking policy and
     *  how this step was classified. Absent for a model with no profile. A
     *  trace that shows the effort without the decision cannot tell a
     *  deliberate value from a default one. */
    thinking?: { mode: string; step: string };
    toolChoice?: unknown;
    /** The body that actually went on the wire, minus messages, as the HTTP
     *  adapter reported it: after a learned-unsupported omission or a
     *  self-heal retry this can be smaller than the fields above. */
    sent?: Record<string, unknown>;
    /** About how many tokens of this turn's own reply the last send carried
     *  behind `messages`: the cap cut the reply off, and it went back to be
     *  continued (openai-compat/cut-off-continuation.ts). */
    carriedReplyTokens?: number;
    /** A hosted adapter's settings that shaped the request but are not the
     *  history or the wire body: the thinking switch, the cache split, the
     *  transport lane (adapters/hosted-turn-trace.ts). */
    options?: Record<string, unknown>;
  };
  response: {
    /** Answer text as streamed, before text-tag tool calls were cut out. */
    rawText: string;
    /** Answer text after extraction — what history keeps. */
    text: string;
    thinking: string;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
    stopReason?: string;
    usage?: { promptTokens?: number; completionTokens?: number; cachedTokens?: number };
    ttftMs?: number;
    promptOverWindow?: boolean;
    stoppedByGuard?: string;
    error: { code: string; message: string } | null;
  };
  timing: { startedAt: string; endedAt: string; modelMs: number };
}

// ── Adapter sandbox boundary (PRD §15 "Sandbox") ─────────────────────────
// These names are forbidden imports inside an adapter module. The
// conformance suite (Issue 02 item I) checks the adapter source against
// this list. Listed by module path / by export name as appropriate.

// Suffix-style entries — match any depth of relative path. The audit only
// flags `from "..."` / `require("...")` whose import string contains one of
// these substrings, so legitimate type-only imports of `adapter-contract` /
// `contract-types` / `types` are unaffected.
export const FORBIDDEN_ADAPTER_IMPORTS: readonly string[] = [
  "canonical-loop/store",
  "canonical-loop/store.js",
  "ops/op-store",
  "ops/op-store.js",
  "ops/event-log",
  "ops/event-log.js",
  "node:child_process",
  "child_process",
] as const;

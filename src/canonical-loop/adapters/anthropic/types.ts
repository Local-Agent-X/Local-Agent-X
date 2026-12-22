// Public types + constants for the Anthropic canonical adapter. Kept here
// so submodules import from a single source-of-truth and the re-export
// surface on ../anthropic.ts stays stable across refactors.
//
// Sandbox boundary note: this file MUST NOT import subprocess primitives
// or OAuth. Only ../anthropic.ts is audited for FORBIDDEN_ADAPTER_IMPORTS,
// but the rule applies transitively — keep this file pure types.

import type { AnthropicEffort } from "../../../anthropic-models.js";
import type { ProviderErrorFields } from "../../../provider-error.js";

export const ANTHROPIC_ADAPTER_NAME = "anthropic";
export const ANTHROPIC_ADAPTER_VERSION = "1.0.0";
export const PROVIDER_STATE_MAX_BYTES_DEFAULT = 256 * 1024;

// ── Transport contract ───────────────────────────────────────────────────

export interface AnthropicTransportRequest {
  model: string;
  systemPrompt: string;
  messages: TransportMessage[];
  tools: TransportTool[];
  signal: AbortSignal;
  maxTokens?: number;
  /**
   * Chat session id, when this transport is driving a chat op. Used for
   * warm-pool keying so a session reuses a long-lived CLI process across
   * turns instead of cold-spawning per request.
   */
  sessionId?: string;
  /**
   * Force a single tool for this request. The transport translates
   * `{type:"tool", name}` into Anthropic's wire-shape tool_choice on the
   * direct-HTTP path; on the CLI path it appends a system-prompt
   * directive because the subprocess doesn't accept tool_choice flags.
   */
  forcedToolChoice?: { type: "tool"; name: string };
  /** Chat lane opt-in to the direct-HTTP OAuth path — see AnthropicAdapterOptions. */
  preferDirectHttp?: boolean;
  /** Turn thinking off (spoken-turn / classifier profile — reasoning time is
   *  dead air in voice). Direct-HTTP path only; the CLI proxy can't stream
   *  thinking regardless. Per-model wire shape and the Fable 5 / Mythos 5
   *  always-on caveat: see StreamOptions.disableThinking in
   *  anthropic-client/types.ts. */
  disableThinking?: boolean;
  /** `output_config.effort` — the low-latency lever for a turn that carries
   *  TOOLS. Prefer this over disableThinking there: with thinking disabled,
   *  Opus 5 can emit a tool call as visible text instead of a tool_use block,
   *  so the call never runs. Per-model support + the disabled-thinking
   *  ceiling: resolveAnthropicEffort in anthropic-models.ts. */
  effort?: AnthropicEffort;
  /** Byte length of the stable prefix of systemPrompt — enables the
   *  two-block system cache split in anthropic-client/stream-api.ts. */
  systemStablePrefixLen?: number;
  /** A person's chat: keep its prompt cache warm while they are away
   *  (StreamOptions.keepCacheWarm). Needs sessionId. */
  keepCacheWarm?: boolean;
  /** Mark the last message with a cache breakpoint (history-tier caching).
   *  Only useful when the system prompt is byte-stable across turns. */
  cacheConversation?: boolean;
  /** See StreamOptions.systemTailInMessages (anthropic-client/types.ts): the system
   *  prompt's per-turn tail goes at the end of the conversation, so the history
   *  before it is read from cache across turns. */
  systemTailInMessages?: boolean;
  /** See StreamOptions.spokenReply (anthropic-client/types.ts). */
  spokenReply?: boolean;
  /** Number of trailing `messages` entries that are sent on this turn only and are
   *  therefore NOT byte-stable (a redirect; 0 or 1). The
   *  cacheConversation breakpoint moves below them. Per-TURN — sourced from
   *  TurnInput.ephemeralTailMessages, not from the adapter's static options. */
  ephemeralTailMessages?: number;
}

export interface TransportMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** The last row of settled history (TurnInput.cacheFrontierMessageId): a
   *  provider with explicit cache breakpoints may place one on it. */
  cacheFrontier?: true;
  /** Required when role === "tool". */
  toolCallId?: string;
  /**
   * Optional assistant tool_calls for round-tripping function_call items
   * across turns. Codex's ChatGPT-backend doesn't support
   * `previous_response_id`, so the message history must include the
   * assistant's prior tool_call(s) before the matching tool_result —
   * otherwise the API rejects with "no tool call found for function call
   * output with call_id …". Set when role === "assistant" and the model
   * emitted tool calls; the per-provider transport translates this to the
   * underlying client's tool-call shape.
   */
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  /** role === "assistant": this row's own reasoning in its provider's shape,
   *  to send back (adapters/row-reasoning.ts). Each transport places it where
   *  its API takes it; set only for the provider and model that produced it. */
  reasoningPayload?: unknown;
  /**
   * Image attachments riding on this message (only meaningful when
   * role === "user"). Each transport picks them up at request time and
   * folds them into the wire format its provider accepts: OpenAI-compat
   * gets multi-part text+image_url base64; Anthropic gets the same
   * multi-part shape and lets `anthropic-client/request.ts` convert it
   * to Anthropic's `image` content blocks. Codex ignores these — its
   * Responses API path doesn't currently support vision.
   */
  images?: Array<{ url: string; name: string; filePath?: string }>;
}

export interface TransportTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * The in-call retry seam is about to re-send the request (transport-retry.ts):
 * `attempt` is the try it is about to make, of `of`, after `waitMs`. `reason`
 * is the failure's category ("overload", "rateLimit", "network", "timeout"),
 * never the provider's words. Not content: no transport yields it, and an
 * adapter forwards it as a `retry_notice` report, never as text. `repair`,
 * when set, is the sentence for the user saying how the request was changed
 * before this send (an image made smaller or left out; image-repair/).
 */
export interface TransportRetryNotice {
  type: "retry_notice";
  attempt: number;
  of: number;
  waitMs: number;
  reason: string;
  repair?: string;
}

export type TransportEvent =
  | TransportRetryNotice
  | { type: "text"; delta: string }
  // Live reasoning-summary delta (Anthropic extended-thinking blocks; the
  // openai-compat and gemini transports also use this shape). The adapter maps
  // it to the canonical `reasoning_chunk` report.
  // An empty delta: the model is reasoning and no text is returned for it.
  | { type: "thinking"; delta: string }
  // A note the model wrote to the user between tool calls, whole, on the
  // models that write it as a thinking block (Claude's progress updates,
  // anthropic-client/thinking-display.ts). Words for the user, like text; the
  // thinking block that carries it goes back to the model, the text does not.
  | { type: "progress_update"; delta: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  // The model is still writing a tool call's arguments (a file's contents can
  // take minutes): no text, no call yet, but the stream is alive.
  | { type: "tool_input"; name: string }
  | { type: "tool_observed"; name: string; arguments?: string }
  // `statusCode`, `retryAfterMs`, `providerCode`: what the provider's reply
  // said, when there was one (provider-error.ts). Every transport sets them
  // where its wire has them (provider-error-shape.test.ts).
  | ({ type: "error"; code: string; message: string; retryable?: boolean } & ProviderErrorFields)
  | {
      type: "done";
      stopReason?: string;
      /**
       * Optional usage from the underlying provider's terminal frame.
       * Captured into providerState so soak-metrics can read it without
       * subscribing to provider-specific shapes. Populated by both the
       * Anthropic and Codex transports when their respective `result` /
       * `done` events carry usage. Cache fields are Anthropic-specific —
       * Codex returns them as undefined.
       */
      usage?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        cacheCreateTokens?: number;
      };
      /** Anthropic direct-HTTP: the response's thinking blocks, unchanged, for
       *  the adapter to keep on the assistant row (row-reasoning.ts). */
      thinkingBlocks?: unknown[];
    };

export interface AnthropicTransport {
  stream(req: AnthropicTransportRequest): AsyncIterable<TransportEvent>;
}

// ── Adapter options ──────────────────────────────────────────────────────

export interface AnthropicAdapterOptions {
  /** Defaults to a transport that wraps `streamAnthropicResponse`. */
  transport?: AnthropicTransport;
  /** Provider model id. Override per-op via a custom factory. */
  model?: string;
  /** System prompt applied to every turn. */
  systemPrompt?: string;
  /** Per-turn output token cap. */
  maxTokens?: number;
  /** PRD §21: 256 KB suggested cap on `provider_state` JSON size. */
  providerStateMaxBytes?: number;
  /**
   * When this adapter drives a chat op, the session id is propagated to
   * the transport so the warm pool reuses one CLI process across turns
   * for the session.
   */
  sessionId?: string;
  /**
   * Forced single tool for this op's first turn — surfaced from the
   * intent classifier in prepare-request.ts. Anthropic's API accepts
   * `tool_choice: { type: "tool", name: "..." }`; the CLI subprocess
   * doesn't expose tool_choice as a flag, so the transport pivots that
   * into a system-prompt directive when the auth path is OAuth/CLI.
   */
  forcedToolChoice?: { type: "tool"; name: string };
  /**
   * Chat lane only: prefer the direct-HTTP OAuth path (real streamed thinking)
   * over the CLI proxy when a direct subscription token is resolvable. Builds
   * and sub-agents leave this unset so they stay on the CLI's agentic loop.
   * Falls back to the CLI path automatically when no direct token is available.
   */
  preferDirectHttp?: boolean;
  /** See AnthropicTransportRequest.disableThinking. */
  disableThinking?: boolean;
  /** See AnthropicTransportRequest.effort. */
  effort?: AnthropicEffort;
  /** See AnthropicTransportRequest.systemStablePrefixLen. */
  systemStablePrefixLen?: number;
  /** See AnthropicTransportRequest.keepCacheWarm. Only the chat runner sets it. */
  keepCacheWarm?: boolean;
  /** See AnthropicTransportRequest.cacheConversation. Defaults to ON: an adapter's
   *  system prompt is fixed at construction and the instance is reused across the op's
   *  turns, and the volatile tail is excluded per turn (ephemeralTailMessages), so the
   *  prefix below the breakpoint is byte-stable within an op by construction. Every
   *  caller that left it unset re-sent its whole growing conversation uncached every
   *  turn: an app build billed 656k of its 783k input tokens at the full rate
   *  (2026-10-14). Pass false only for a caller whose prompt changes per turn. */
  cacheConversation?: boolean;
  /** See StreamOptions.systemTailInMessages (anthropic-client/types.ts): the system
   *  prompt's per-turn tail goes at the end of the conversation, so the history
   *  before it is read from cache across turns. */
  systemTailInMessages?: boolean;
  /** The turn's reply is read aloud (voice), so the model's notes between
   *  tool calls stay with its reasoning (StreamOptions.spokenReply). */
  spokenReply?: boolean;
}

// ── Stream-consume result ────────────────────────────────────────────────
//
// What the per-turn streaming loop accumulates before the adapter
// finalizes the assistant message and computes terminalReason. Mirrors
// openai-compat's StreamOnceResult shape but with Anthropic-specific
// usage fields (cache read/create tokens).

export interface StreamConsumeResult {
  /** What the model told the user: its text and its progress updates, in the
   *  order they arrived. */
  assembledText: string;
  /** The text blocks alone, when the step also had progress updates: what goes
   *  back as text beside the thinking blocks that carry the updates. */
  textWithoutUpdates?: string;
  /** The thinking deltas as streamed, for the turn's trace. */
  assembledThinking: string;
  /** When the first text, thinking or tool call arrived (epoch ms). */
  firstEventAt: number | undefined;
  /** The response's thinking blocks as the API sent them (direct-HTTP only). */
  thinkingBlocks?: unknown[];
  toolCallIds: string[];
  /**
   * Full tool calls this turn emitted ({id,name,arguments}) — kept so the
   * adapter can persist them on the finalized assistant message's
   * `content.toolCalls`. Without this the next turn replays tool_result rows
   * with no matching tool_use block and the Anthropic Messages API 400s
   * ("unexpected tool_use_id … must have a corresponding tool_use block").
   * The `toolCallIds` array remains the count/outstanding signal; this carries
   * the payload for history rebuild. Mirrors Codex's pendingToolCalls.
   */
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  firstError: { code: string; message: string } | null;
  providerStop: string | undefined;
  usageInputTokens: number | undefined;
  usageOutputTokens: number | undefined;
  cacheReadTokens: number | undefined;
  cacheCreateTokens: number | undefined;
  /** Mid-stream user-inject interrupt — caller should set its own aborted
   *  flag so post-stream handling treats the turn as aborted. */
  interruptedByInject: boolean;
}

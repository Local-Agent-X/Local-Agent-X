/**
 * Provider adapter types — shared across every adapter (Anthropic HTTP,
 * Anthropic CLI, OpenAI, Codex, Ollama, etc.). Single source of truth so
 * adapters stay interchangeable and the dispatcher (run-standard.ts after
 * migration) can swap them without per-provider conditionals.
 *
 * Each adapter is one file implementing the same interface.
 */

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ToolDefinition, ServerEvent } from "../../types.js";
import type { WireReasoningEffort } from "../reasoning-effort.js";
import type { ProviderErrorFields } from "../../provider-error.js";

/**
 * Normalized request shape that every adapter accepts. The dispatcher
 * builds this once from AgentOptions; adapters translate it into their
 * provider-specific format internally.
 */
export interface ProviderRequest {
  apiKey: string;
  model: string;
  baseURL?: string;
  systemPrompt: string;
  messages: ChatCompletionMessageParam[];
  tools: ToolDefinition[];
  /** null = leave it to the runtime: a local model whose author's value nobody
   *  states. Absent = the generic default. */
  temperature?: number | null;
  /** Nucleus sampling. Sent only when set: Ollama's /v1 forces 1.0 when a
   *  request omits it, overriding the Modelfile — a model profile supplies it. */
  topP?: number;
  presencePenalty?: number;
  /** Sampling the Chat Completions wire has no field for; only the Ollama
   *  native transport sends them (options.top_k / min_p / repeat_penalty). */
  topK?: number;
  minP?: number;
  repeatPenalty?: number;
  /** The output cap, sent as given; absent = no cap on the wire. The
   *  openai-compat seam decides it (canonical-loop/adapters/openai-compat/
   *  local-cap.ts), including the local runaway default. */
  maxTokens?: number;
  /** User-selected thinking depth for reasoning models. Adapters map it to
   *  their wire param (reasoning_effort / reasoning.effort); absent = medium. */
  reasoningEffort?: WireReasoningEffort;
  /** Force tool use on this request. "required" = model MUST call a
   *  tool of its choosing. `{ type: "tool", name }` = pin to the named
   *  tool (explicit build route). */
  toolChoice?: "auto" | "required" | { type: "tool"; name: string };
  /** Session id for downstream tracking (MCP bridge, telemetry). */
  sessionId?: string;
  /** Abort signal — adapters MUST honor this (kill subprocess, abort fetch). */
  signal?: AbortSignal;
  /** Per-event callback for streaming UI updates. Adapters emit normalized events. */
  onEvent?: (event: ServerEvent) => void;
  /** Codex-style response chaining — pass back the previous turn's responseId
   *  to keep the encrypted reasoning chain alive without resending it. */
  previousResponseId?: string;
  /** Wire-level structured output (OpenAI `response_format: json_schema`).
   *  Optional and best-effort: adapters/providers that don't support it
   *  ignore it silently, so callers MUST NOT depend on it being honored. */
  responseFormat?: { type: "json_schema"; name: string; schema: Record<string, unknown>; strict?: boolean };
}

/**
 * Normalized streaming chunk emitted by every adapter. Callers iterate
 * the stream and dispatch on `type` — provider-specific event shapes are
 * translated to this in the adapter.
 */
export type StreamChunk =
  /** The request body the adapter finally sent (after any self-heal retry),
   *  minus the messages: which params were on the wire and their values. */
  | { type: "request_sent"; params: Record<string, unknown> }
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "tool_call_delta"; id: string; argumentsDelta: string }
  /** The model is still writing a tool call's arguments (`name` when the
   *  provider has said it): nothing to show yet, but the stream is alive. A
   *  long file write is minutes of these. Every provider that streams a call
   *  in pieces yields it (provider-writing-signal.test.ts). */
  | { type: "tool_input"; name: string }
  | { type: "thinking"; delta: string }
  /** Codex encrypted reasoning item — opaque to non-Codex callers, must
   *  be preserved verbatim and threaded back via previousResponseId. */
  | { type: "reasoning"; item: unknown }
  /** `cachedTokens` is the prompt-prefix count the runtime served from its
   *  KV cache (OpenAI `prompt_tokens_details.cached_tokens`; Ollama reports
   *  it too). Absent when the endpoint does not say. */
  | { type: "usage"; promptTokens: number; completionTokens: number; cachedTokens?: number }
  /** `responseId` is set by Codex (Responses API chain) and undefined elsewhere.
   *  `firstTokenMs` is time-to-first-token measured by the adapter from the
   *  request's start to the first content, reasoning or tool-call delta. */
  | { type: "done"; stopReason: string; responseId?: string; firstTokenMs?: number }
  /** `statusCode`, `retryAfterMs`, `providerCode`: what the provider's reply
   *  said, when there was one (provider-error.ts, provider-error-shape.test.ts). */
  | ({ type: "error"; message: string } & ProviderErrorFields)
  | { type: "mcp_activity"; toolName?: string; arguments?: string };

/**
 * A done chunk's stop when the provider's stream ended without the provider's
 * own terminal event, so no stop reason was given. With nothing in the turn it
 * is a dropped stream: the transport retry re-sends it (transport-retry.ts
 * invariant 7), and if every try comes back empty the turn loop's empty-turn
 * terminal says to send again, then to reconnect (empty-turn-termination.ts).
 * A lapsed ChatGPT sign-in can look like this too (an empty stream, not a 401).
 */
export const STREAM_CLOSED_STOP = "stream_closed";

/**
 * How a stream ended, for a wire whose end is a field it may never send
 * (OpenAI-compatible finish_reason, Ollama's done line): the reason it gave
 * (or "abort"), else end_turn when the model sent something, else
 * STREAM_CLOSED_STOP. `seen` is "" until the wire names one.
 */
export function endOfStreamStop(seen: string, gotOutput: boolean): string {
  return seen || (gotOutput ? "end_turn" : STREAM_CLOSED_STOP);
}

/**
 * Tool call as emitted in the final response (when not streaming
 * incrementally). Used by callers who want a synchronous summary
 * after the stream closes.
 */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

/**
 * What an adapter returns from `invoke()` — the non-streaming
 * convenience path. Streaming adapters MAY implement this by collecting
 * their own stream into a single result.
 */
export interface ProviderResponse {
  text: string;
  toolCalls: ToolCall[];
  usage: { promptTokens: number; completionTokens: number };
  stopReason: string;
}

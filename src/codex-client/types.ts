// Types + constants for the ChatGPT Codex Responses API client. Kept here
// so request/parse/orchestrator modules import a single source of truth.

import type { ReasoningItem } from "../codex-message-convert.js";
import type { ClassificationResult } from "../response-classifier.js";

/** The ChatGPT Codex backend every subscription route hangs off: Responses
 *  (`/responses`) for chat, `/images/generations` and `/images/edits` for images. */
export const CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const CODEX_URL = `${CODEX_BASE_URL}/responses`;

export interface CodexTool {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Always sent, and always false. Left out, the Responses API turns strict
   *  mode on and makes every parameter required (seen in its own echo of the
   *  tool, 2026-12-29), so the model fills the ones it has no use for with
   *  0 and "": a click on a selector arrived with `ref: 0` and nine blanks. */
  strict: false;
}

export interface CodexStreamEvent {
  type: string;
  // response.output_text.delta / response.reasoning_summary_text.delta
  delta?: string;
  // response.reasoning_summary_text.done carries the full summary text; keyed
  // for dedup by item_id + summary_index.
  text?: string;
  item_id?: string;
  summary_index?: number;
  // response.output_text.annotation.added: the page a source marker cites
  annotation?: unknown;
  // response.function_call_arguments.delta
  name?: string;
  call_id?: string;
  // response.completed / response.done / response.incomplete
  response?: {
    id?: string;
    /** "completed", or "incomplete" with the reason beside it. */
    status?: string;
    incomplete_details?: { reason?: string };
    output?: Array<{
      type: string;
      id?: string;
      content?: Array<{ type?: string; text?: string; annotations?: unknown[] }>;
      name?: string;
      call_id?: string;
      arguments?: string;
      // Reasoning items
      summary?: Array<{ type?: string; text?: string }>;
      encrypted_content?: string;
    }>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      /** The part of input_tokens served from the prompt cache. */
      input_tokens_details?: { cached_tokens?: number };
    };
  };
}

export interface CodexResponse {
  text: string;
  toolCalls: Array<{
    id: string;
    name: string;
    arguments: string;
  }>;
  reasoning: ReasoningItem[];
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number };
}

export type CodexStreamYield =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  // A piece of a function call's arguments arrived: the call is still being
  // written (the whole call follows as `tool_call`).
  | { type: "tool_input"; name: string }
  // OpenAI ran its own web search (request.ts OPENAI_SEARCH_TOOL); `arguments`
  // is what it searched for. Not a call for LAX to run.
  | { type: "provider_search"; arguments: string }
  // Live reasoning-summary delta (Responses API `reasoning: { summary }`).
  // Distinct from the end-of-turn `reasoning` item below, which carries the
  // encrypted reasoning payload replayed for context-chaining, not UI text.
  | { type: "reasoning_summary"; delta: string }
  | { type: "reasoning"; item: ReasoningItem }
  | {
      type: "done";
      usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; classification?: ClassificationResult };
      responseId?: string;
      /** The response's status ("completed"), or for an incomplete one its
       *  reason ("max_output_tokens", "content_filter"). Absent when the
       *  stream ended without a terminal event. */
      stopReason?: string;
      reasoning: ReasoningItem[];
    };

export interface CodexToolCallAccum {
  id: string;
  callId: string;
  itemId: string;
  name: string;
  arguments: string;
}

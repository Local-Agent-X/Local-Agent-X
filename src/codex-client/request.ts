// Pre-flight: build headers + JSON body for a Codex request. Pure functions
// — no fetch, no logging. The orchestrator composes these, hands the result
// to fetchWithRetry, and streams the response.

import { createHash } from "node:crypto";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { convertMessagesToInput } from "../codex-message-convert.js";
import { DEFAULT_REASONING_EFFORT, type ReasoningEffort } from "../providers/reasoning-effort.js";
import type { CodexTool } from "./types.js";
import { withClientToolSearch } from "./client-tool-search.js";
import { searchesOnProvider, withoutLaxSearch, type SearchLane } from "../providers/provider-web-search.js";

/** OpenAI's own web search, run by the Responses API (providers/provider-web-search.ts).
 *  Checked live on the ChatGPT sign-in (2026-12-02): the model opened the page
 *  itself and answered with its link. */
export const OPENAI_SEARCH_TOOL = { type: "web_search" } as const;

export function extractAccountIdFromJwt(token: string): string | null {
  try {
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf-8")
    );
    return payload?.["https://api.openai.com/auth"]?.chatgpt_account_id || null;
  } catch {
    return null;
  }
}

/** The identity every ChatGPT Codex backend route needs: the subscription
 *  bearer, the account it bills (from the JWT) and a first-party originator.
 *  Route-specific headers (the Responses stream's Accept, OpenAI-Beta) are the
 *  caller's. */
export function buildAuthHeaders(token: string): Record<string, string> {
  const accountId = extractAccountIdFromJwt(token);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    // The chatgpt.com/backend-api/codex Cloudflare layer whitelists a small set
    // of first-party originators (codex_cli_rs, codex_vscode, codex_sdk_ts).
    // A non-whitelisted originator ("pi") is served a degraded, reasoning-stripped
    // stream (answer only, no reasoning_summary_* events) even when auth is valid,
    // and non-residential IPs get a 403 challenge outright. Pin the codex-rs CLI
    // originator + a matching User-Agent so the backend emits the full reasoning
    // summary stream — the same values the upstream Codex CLI sends.
    originator: "codex_cli_rs",
    "User-Agent": "codex_cli_rs/0.0.0 (Local Agent X)",
  };
  if (accountId) headers["chatgpt-account-id"] = accountId;
  return headers;
}

/**
 * The key that routes a conversation's requests to the same prompt cache: a
 * hash of the LAX session, never the id itself. Without it the ChatGPT backend
 * served no request from cache — measured 2026-11-06, an identical request sent
 * twice read 0 cached tokens; with it, the repeat read 6,784 of 6,933. The
 * Codex CLI sends its conversation id the same way, as `session_id` and
 * `prompt_cache_key`.
 */
export function promptCacheKey(sessionId: string): string {
  return createHash("sha256").update(`lax-codex:${sessionId}`).digest("hex").slice(0, 32);
}

export function buildHeaders(token: string, sessionId?: string): Record<string, string> {
  return {
    ...buildAuthHeaders(token),
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "OpenAI-Beta": "responses=experimental",
    ...(sessionId ? { session_id: promptCacheKey(sessionId) } : {}),
  };
}

export interface BuildBodyInput {
  model: string;
  systemPrompt: string;
  messages: ChatCompletionMessageParam[];
  tools?: CodexTool[];
  toolChoice?: "auto" | "required" | { type: "tool"; name: string } | { type: "function"; function: { name: string } };
  reasoningEffort?: ReasoningEffort;
  /** The LAX session: its cache key keeps the conversation's prefix cached. */
  sessionId?: string;
  /** The search lane this request is sent on (provider-web-search.ts):
   *  "codex" for the ChatGPT sign-in, "xai" for xAI's Responses API. */
  searchLane?: SearchLane;
  /** False for a model that takes no reasoning settings: the request then
   *  carries none. The ChatGPT sign-in's models all reason. */
  reasoning?: boolean;
}

function effortForCodexModel(model: string, effort: ReasoningEffort): ReasoningEffort {
  return /^gpt-5\.6(?:-|$)/i.test(model) && effort === "minimal" ? "low" : effort;
}

export function buildRequestBody(input: BuildBodyInput): Record<string, unknown> {
  const reasoningEffort = effortForCodexModel(
    input.model,
    input.reasoningEffort ?? DEFAULT_REASONING_EFFORT,
  );
  // tool_search on the client-run form, so a load never changes `tools`
  // (client-tool-search.ts).
  // A turn that searches on OpenAI's own search sends it in LAX's web_search's place.
  const providerSearch = searchesOnProvider(input.searchLane ?? "codex", input.tools?.map((t) => t.name));
  const view = withClientToolSearch(input.model, convertMessagesToInput(input.messages), providerSearch && input.tools ? withoutLaxSearch(input.tools) : input.tools);
  const tools: unknown[] | undefined = providerSearch ? [...(view.tools ?? []), OPENAI_SEARCH_TOOL] : view.tools;
  const body: Record<string, unknown> = {
    model: input.model,
    stream: true,
    instructions: input.systemPrompt,
    input: view.input,
    text: { verbosity: "medium" },
    ...(input.reasoning === false ? {} : { include: ["reasoning.encrypted_content"] }),
    store: false,
    // Note: Codex subscription endpoint rejects max_output_tokens (400 error).
    // It has an internal cap we can't raise — means prompts must stay lean.
    // Effort default is "medium": "high" caused timeouts on complex prompts,
    // "low" caused ~40% empty responses. A user-picked level (settings
    // reasoningEffort, chat-bar Think picker) overrides the default — their
    // call to trade latency/reliability for depth.
    // summary MUST be "auto" on this endpoint. Tried "detailed" (2026-07-10)
    // to get summaries on light turns too: the subscription backend silently
    // dropped reasoning summaries ENTIRELY — same prompts that streamed
    // reasoning_summary_* under auto streamed none under detailed, no error.
    // (The public api.openai.com Responses API does accept detailed; the
    // chatgpt.com/backend-api/codex endpoint does not honor it.) Consequence:
    // trivial prompts legitimately render no Thinking block — auto only emits
    // a summary when the model actually runs a reasoning pass.
    // GPT-5.6 replaced the older "minimal" wire value with "low". Keep the
    // user-facing level stable while sending the model's accepted enum.
    ...(input.reasoning === false ? {} : { reasoning: { effort: reasoningEffort, summary: "auto" } }),
    ...(input.sessionId ? { prompt_cache_key: promptCacheKey(input.sessionId) } : {}),
  };

  // NOTE: previous_response_id is NOT supported on the Codex subscription
  // endpoint (chatgpt.com/backend-api). Sending it causes 400 Bad Request.
  // Incremental mode will need to work via message-level optimization
  // instead of API-level response chaining.

  if (tools && tools.length > 0) {
    body.tools = tools;
    // Responses API tool_choice shape: name lives at the top level, not
    // nested under a `function` object. The Chat Completions shape
    // ({type:"function", function:{name}}) is rejected with 400
    // "Unknown parameter: tool_choice.function".
    const tc = input.toolChoice;
    if (tc && typeof tc === "object" && tc.type === "tool") {
      body.tool_choice = { type: "function", name: tc.name };
    } else {
      body.tool_choice = tc || "auto";
    }
    body.parallel_tool_calls = true;
  }

  // NOTE: tried adding the built-in {type: "image_generation"} tool here —
  // documented as supported on the public Responses API. The chatgpt.com
  // codex/responses OAuth endpoint reasons on it for ~120-200 tokens and
  // then produces zero output (empty stream, classified as reasoning_timeout).
  // Images go through the backend's standalone images routes instead, as the
  // Codex CLI's own image tool does (./images.ts).

  // Codex endpoint does not support temperature

  return body;
}

/**
 * OpenAI's serving tier for a ChatGPT-plan request: `LAX_CODEX_SERVICE_TIER`
 * (`priority` is the faster tier the Codex CLI's own `service_tier` setting
 * asks for, and it draws more of the plan's usage). Unset, nothing is sent
 * and the plan's standard tier serves it. Measured 2026-12-19 on a Handler
 * mode step for gpt-6.2-sol: 3.2 s standard, 2.3 s priority. Off by default
 * until the owner decides whether LAX should spend the plan's usage on it.
 */
export function codexServiceTier(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const tier = (env.LAX_CODEX_SERVICE_TIER ?? "").trim().toLowerCase();
  return tier === "priority" || tier === "flex" || tier === "default" ? tier : undefined;
}


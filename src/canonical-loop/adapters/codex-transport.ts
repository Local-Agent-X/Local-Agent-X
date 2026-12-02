/**
 * Default Codex transport for the canonical loop.
 *
 * Wraps CodexCliAdapter (Responses API) and exposes it through the
 * AnthropicTransport interface so CodexAdapter can reuse the same
 * adapter scaffolding. The extra `previousResponseId` field enables
 * incremental-mode chaining across turns.
 *
 * This file is intentionally separate from codex.ts so the adapter
 * sandbox audit (PRD §15 conformance I) scopes correctly.
 */
import type {
  AnthropicTransportRequest,
  TransportEvent,
} from "./anthropic.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ReasoningEffort } from "../../providers/reasoning-effort.js";
import { imagesToOpenAIParts } from "./images-to-openai-parts.js";
import type { CredentialSource } from "../../auth/auth-provider.js";
import type { ReasoningItem } from "../../codex-message-convert.js";
import type { StreamChunk } from "../../providers/adapter/types.js";
import { carriedErrorFields, providerErrorFieldsOf } from "../../provider-error.js";

export interface CodexTransportRequest extends AnthropicTransportRequest {
  previousResponseId?: string;
  /** User-selected thinking depth — forwarded to the Responses API body. */
  reasoningEffort?: ReasoningEffort;
}

export interface CodexTransport {
  // `thinking` carries the live reasoning-summary delta — same convention the
  // openai-compat and gemini transports use; the adapter maps it to the
  // canonical `reasoning_chunk` report. Not in the shared TransportEvent
  // contract, so it's unioned in here.
  // `done` also carries the turn's encrypted reasoning items, for the adapter
  // to keep on the assistant row and send back next step (row-reasoning.ts).
  stream(req: CodexTransportRequest): AsyncIterable<(TransportEvent | { type: "thinking"; delta: string }) & { responseId?: string; reasoningItems?: ReasoningItem[] }>;
}

/** Each reasoning item once: the client yields it as it streams and again in
 *  its end-of-response list. */
function addReasoningItem(items: ReasoningItem[], item: ReasoningItem): void {
  const same = (a: ReasoningItem) => (item.id ? a.id === item.id : a.encrypted_content === item.encrypted_content);
  if (!items.some(same)) items.push(item);
}

export function defaultCodexTransport(pinned?: { credential: string; source: CredentialSource }): CodexTransport {
  return {
    async *stream(req: CodexTransportRequest) {
      const { getApiKey } = await import("../../auth/index.js");
      const { CodexCliAdapter } = await import("../../providers/adapters/codex-cli.js");

      let apiKey: string;
      try {
        if (pinned && pinned.source !== "oauth") throw new Error(`Codex transport does not support ${pinned.source} credentials`);
        apiKey = pinned?.credential ?? await getApiKey();
      } catch (e) {
        // No usable OpenAI/ChatGPT credential — either never connected, or
        // the stored token couldn't be refreshed (refresh token revoked,
        // e.g. after signing in on another device). Lead with the fix; keep
        // the scrubbed underlying reason for debugging.
        yield {
          type: "error" as const,
          code: "auth_unavailable",
          message:
            "OpenAI/ChatGPT not connected or its session expired — reconnect OpenAI to continue. (" +
            scrub((e as Error).message ?? "codex auth not configured") +
            ")",
          retryable: false,
        };
        yield { type: "done" as const };
        return;
      }

      const adapter = new CodexCliAdapter();
      const messages = req.messages.map(toOaiMessage);
      const tools = req.tools.map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters as Record<string, unknown>,
      }));

      // Forced single-tool selection from the intent classifier. Pass
      // the canonical `{type:"tool", name}` shape; the codex-cli adapter
      // forwards it through ProviderRequest, and streamCodexResponse
      // converts to the API's `{type:"function", function:{name}}` shape.
      // Verify the named tool is in this turn's tools list before
      // forcing — otherwise the API would 400.
      const forced = req.forcedToolChoice;
      const canonicalToolChoice = forced && tools.some(t => t.name === forced.name)
        ? forced
        : "auto" as const;

      try {
        const stream = adapter.stream({
          apiKey,
          model: req.model,
          messages,
          systemPrompt: req.systemPrompt,
          tools: tools as Parameters<typeof adapter.stream>[0]["tools"],
          previousResponseId: req.previousResponseId,
          reasoningEffort: req.reasoningEffort,
          sessionId: req.sessionId,
          toolChoice: canonicalToolChoice,
          signal: req.signal,
        });

        yield* transportEvents(stream, req.signal);
      } catch (e) {
        yield {
          type: "error" as const,
          code: "transport_exception",
          message: scrub((e as Error).message ?? String(e)),
          retryable: false,
          ...providerErrorFieldsOf(e),
        };
        yield { type: "done" as const };
      }
    },
  };
}

/** The Codex client's stream as transport events. */
async function* transportEvents(stream: AsyncIterable<StreamChunk>, signal: AbortSignal | undefined) {
  // Codex emits a separate `usage` event BEFORE `done`. Buffer it so
  // we can attach to the canonical `done` frame's optional usage
  // field — same shape soak-metrics already reads from anthropic.
  let pendingUsage: { inputTokens: number; outputTokens: number; cachedTokens?: number } | undefined;
  const reasoningItems: ReasoningItem[] = [];

  for await (const chunk of stream) {
    if (signal?.aborted) return;
    switch (chunk.type) {
      case "text":
        if (chunk.delta) yield { type: "text" as const, delta: chunk.delta };
        break;
      case "thinking":
        if (chunk.delta) yield { type: "thinking" as const, delta: chunk.delta };
        break;
      case "tool_input":
        yield { type: "tool_input" as const, name: chunk.name };
        break;
      case "mcp_activity":
        // The provider ran this tool itself (its own web search): recorded, not dispatched.
        if (chunk.toolName) yield { type: "tool_observed" as const, name: chunk.toolName, ...(chunk.arguments ? { arguments: chunk.arguments } : {}) };
        break;
      case "tool_call":
        yield {
          type: "tool_call" as const,
          id: chunk.id,
          name: chunk.name,
          arguments: chunk.arguments,
        };
        break;
      case "usage": {
        // Codex CLI's separate usage event — buffer until done.
        const u = chunk as { promptTokens?: number; completionTokens?: number; cachedTokens?: number };
        pendingUsage = {
          inputTokens: u.promptTokens ?? 0,
          outputTokens: u.completionTokens ?? 0,
          ...(u.cachedTokens !== undefined ? { cachedTokens: u.cachedTokens } : {}),
        };
        break;
      }
      case "reasoning":
        addReasoningItem(reasoningItems, (chunk as { item: ReasoningItem }).item);
        break;
      case "done":
        yield {
          type: "done" as const,
          stopReason: chunk.stopReason,
          responseId: chunk.responseId,
          usage: pendingUsage,
          ...(reasoningItems.length > 0 ? { reasoningItems } : {}),
        };
        return;
      case "error":
        yield {
          type: "error" as const,
          code: "transport_error",
          message: scrub(chunk.message),
          retryable: false,
          ...carriedErrorFields(chunk),
        };
        break;
    }
  }
}

export function toOaiMessage(m: AnthropicTransportRequest["messages"][number]): ChatCompletionMessageParam {
  // A row's own reasoning items go back as `_reasoning`, which
  // codex-message-convert.ts replays ahead of the row's calls and text.
  const reasoning = m.role === "assistant" && Array.isArray(m.reasoningPayload) ? { _reasoning: m.reasoningPayload } : {};
  // Assistant turns that emitted tool_calls must round-trip them in the
  // Chat Completions message shape so codex-message-convert.ts sees the
  // tool_calls field and emits matching `function_call` input items.
  // Without this the next turn's function_call_output orphans on Codex.
  if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: m.content || null,
      tool_calls: m.toolCalls.map(tc => ({
        id: tc.id,
        type: "function" as const,
        function: { name: tc.name, arguments: tc.arguments },
      })),
      ...reasoning,
    } as ChatCompletionMessageParam;
  }
  if (m.role === "assistant") {
    return { role: "assistant", content: m.content, ...reasoning } as ChatCompletionMessageParam;
  }
  if (m.role === "user" && m.images && m.images.length > 0) {
    // gpt-5/gpt-5.5 on the Responses API support vision via input_image
    // content blocks. codex-message-convert.ts maps OpenAI Chat
    // Completions `image_url` parts into the Responses API shape, so
    // emitting the same multi-part user content used by openai-compat
    // and the anthropic transport works here too — different downstream
    // mapper, same upstream wire shape.
    return {
      role: "user",
      content: imagesToOpenAIParts(m.content, m.images),
    } as ChatCompletionMessageParam;
  }
  if (m.role === "system" || m.role === "user") {
    return { role: m.role, content: m.content } as ChatCompletionMessageParam;
  }
  return {
    role: "tool",
    tool_call_id: m.toolCallId ?? "tc-unknown",
    content: m.content,
  } as ChatCompletionMessageParam;
}

function scrub(s: string): string {
  if (!s) return s;
  return s
    .replace(/sk-[a-zA-Z0-9_\-]+/g, "[REDACTED_KEY]")
    .replace(/Bearer\s+[a-zA-Z0-9_\-\.]+/gi, "Bearer [REDACTED]");
}

/**
 * Default Anthropic transport (Issue 09).
 *
 * Wraps the existing `streamAnthropicResponse` (CLI proxy / direct API
 * routing decided by the auth-anthropic module) and exposes it through
 * the adapter-facing `AnthropicTransport` interface.
 *
 * This file is intentionally separate from `anthropic.ts` so the adapter
 * sandbox audit (PRD §15 conformance I) sees only the adapter's own
 * imports — `node:child_process`, OAuth internals, and provider parse
 * logic live behind this transport boundary.
 *
 * Token resolution:
 *   - Lazy at first request via `getAnthropicApiKey`.
 *   - The token is held in this module's closure; it is NEVER passed to
 *     the canonical loop and NEVER appears in `provider_state` or events.
 *   - If the user has not authenticated, `getAnthropicApiKey` throws —
 *     the adapter surfaces that as an `error` adapter_report.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type {
  AnthropicTransport,
  AnthropicTransportRequest,
  TransportEvent,
} from "./anthropic.js";
import { imagesToOpenAIParts } from "./images-to-openai-parts.js";
import { randomId } from "../../util/ids.js";
import type { CredentialSource } from "../../auth/auth-provider.js";
import type { StreamEvent } from "../../anthropic-client/types.js";
import { carriedErrorFields, providerErrorFieldsOf } from "../../provider-error.js";

export function defaultAnthropicTransport(pinned?: { credential: string; source: CredentialSource }): AnthropicTransport {
  return {
    async *stream(req: AnthropicTransportRequest): AsyncIterable<TransportEvent> {
      const { streamAnthropicResponse } = await import("../../anthropic-client/index.js");
      const { getAnthropicApiKey, getAnthropicDirectToken } = await import("../../auth/anthropic.js");

      let token: string;
      try {
        if (pinned) {
          if (pinned.source !== "oauth" && pinned.source !== "env" && pinned.source !== "secrets-store") {
            throw new Error(`Anthropic transport does not support ${pinned.source} credentials`);
          }
          token = pinned.credential;
        } else {
        // Chat lane: try the direct-HTTP OAuth token first (real streamed
        // thinking). If none is resolvable, fall through to getAnthropicApiKey
        // — which yields the "cli" sentinel and routes through the CLI proxy.
        let direct: string | null = null;
        if (req.preferDirectHttp) {
          try {
            const raw = await getAnthropicDirectToken();
            if (raw) {
              const { wrapDirectOAuthToken } = await import("../../anthropic-client/oauth-direct.js");
              direct = wrapDirectOAuthToken(raw);
            }
          } catch { /* fall back to CLI path below */ }
          // Make the path choice observable — the CLI proxy can't stream
          // thinking text, so "why is the Thinking block empty" is answered by
          // whether we secured a direct token here.
          const { createLogger } = await import("../../logger.js");
          createLogger("anthropic-transport").info(
            direct
              ? "[anthropic] chat → direct-HTTP OAuth path (thinking enabled)"
              : "[anthropic] chat → CLI proxy (no direct token; thinking unavailable — authenticate Anthropic via Settings to enable)",
          );
        }
          token = direct ?? await getAnthropicApiKey();
        }
      } catch (e) {
        yield {
          type: "error",
          code: "auth_unavailable",
          message: scrub((e as Error).message ?? "anthropic auth not configured"),
          retryable: false,
        };
        yield { type: "done" };
        return;
      }

      const messages = req.messages.map(toOpenAiMessage);

      // Forced single-tool selection from the intent classifier. The
      // HTTP path consumes `forcedToolName` natively (Anthropic accepts
      // `tool_choice: { type: "tool", name }` in the request body). The
      // CLI/OAuth path can't pass tool_choice via subprocess flags, and
      // the soft system-prompt directive we used to inject here triggered
      // the model into "Claude-Code-internal-format" mode — it would
      // emit its native tool-call markdown (or worse, a hallucinated
      // routing token like `//gpu_dispatch:builder`) as plain text
      // instead of using the API's structured tool_use channel. The
      // explicit build route already narrows the tool list to the target
      // tool, so we drop the directive and let the model pick. The
      // forcedToolName is still passed through; HTTP-path consumers use
      // it, the CLI path ignores it.
      const forced = req.forcedToolChoice;

      try {
        const stream = streamAnthropicResponse({
          token,
          model: req.model,
          messages,
          systemPrompt: req.systemPrompt,
          tools: req.tools.length > 0 ? req.tools : undefined,
          maxTokens: req.maxTokens,
          signal: req.signal,
          sessionId: req.sessionId,
          forcedToolName: forced?.name,
          ...thinkingFieldsOf(req),
          ...cacheFieldsOf(req),
        });

        for await (const ev of stream) {
          if (req.signal.aborted) return;
          if (ev.type === "text" && ev.delta) {
            yield { type: "text", delta: ev.delta };
          } else if (ev.type === "thinking") {
            // Reasoning summary → thinking lane, or with no text the model
            // reasoning unseen. From the HTTP API path (stream-api.ts sets
            // `display`); the hidden CLI path relays whatever the `claude`
            // CLI streams.
            yield { type: "thinking", delta: ev.delta ?? "" };
          } else if (ev.type === "progress_update" && ev.delta) {
            yield { type: "progress_update", delta: ev.delta };
          } else if (ev.type === "tool_call") {
            yield {
              type: "tool_call",
              id: ev.id ?? randomId("tc"),
              name: ev.name ?? "",
              arguments: ev.arguments ?? "",
            };
          } else if (ev.type === "tool_input") {
            yield { type: "tool_input", name: ev.name ?? "" };
          } else if (ev.type === "error") {
            // The direct-HTTP path sets the reply's status, wait and error
            // type. The hidden CLI proxy (stream-cli/) cannot: the `claude`
            // subprocess reports a failure as result text, never the reply.
            yield {
              type: "error",
              code: "transport_error",
              message: scrub(ev.error ?? "unknown anthropic transport error"),
              retryable: false,
              ...carriedErrorFields(ev),
            };
          } else if (ev.type === "done") {
            yield doneEvent(ev);
          } else if (ev.type === "mcp_activity") {
            // The CLI/MCP path executed this tool itself inside the subprocess; we
            // surface its NAME so the canonical loop can categorize the op. It does
            // NOT re-dispatch — the tool already ran. Nameless frames carry no
            // signal, so skip them.
            if (ev.name) {
              yield { type: "tool_observed", name: ev.name, ...(ev.arguments ? { arguments: ev.arguments } : {}) };
            }
          }
        }
      } catch (e) {
        yield {
          type: "error",
          code: "transport_exception",
          message: scrub((e as Error).message ?? String(e)),
          retryable: false,
          ...providerErrorFieldsOf(e),
        };
        yield { type: "done" };
      }
    },
  };
}

// ── helpers ──────────────────────────────────────────────────────────────

/** The client's end-of-response event: the stop, the usage with its cache
 *  fields, and the response's thinking blocks for replay. */
function doneEvent(ev: StreamEvent): TransportEvent {
  return {
    type: "done",
    stopReason: ev.stopReason,
    usage: ev.usage
      ? {
          inputTokens: ev.usage.inputTokens,
          outputTokens: ev.usage.outputTokens,
          cacheReadTokens: ev.usage.cacheReadTokens,
          cacheCreateTokens: ev.usage.cacheCreateTokens,
        }
      : undefined,
    ...(ev.thinkingBlocks ? { thinkingBlocks: ev.thinkingBlocks } : {}),
  };
}

/** The request's prompt-cache fields, as the wire options carry them. Each is
 *  silent to lose (the request still succeeds, the cache just stops hitting),
 *  so they travel together. toOpenAiMessage maps 1:1, so a flagged row's
 *  transport index is its index in the options' messages. */
function cacheFieldsOf(req: AnthropicTransportRequest) {
  const frontiers = req.messages.flatMap((m, i) => (m.cacheFrontier ? [i] : []));
  return {
    systemStablePrefixLen: req.systemStablePrefixLen,
    cacheConversation: req.cacheConversation,
    systemTailInMessages: req.systemTailInMessages,
    ephemeralTailMessages: req.ephemeralTailMessages,
    cacheFrontierIndexes: frontiers.length > 0 ? frontiers : undefined,
    keepCacheWarm: req.keepCacheWarm,
  };
}

/** How the model thinks on this request and what of its thinking comes back:
 *  a spoken reply (voice) keeps the notes it writes between tool calls with the
 *  reasoning, where they are not read aloud (anthropic-client/thinking-display.ts). */
function thinkingFieldsOf(req: AnthropicTransportRequest) {
  return { disableThinking: req.disableThinking, effort: req.effort, spokenReply: req.spokenReply };
}

function toOpenAiMessage(m: AnthropicTransportRequest["messages"][number]): ChatCompletionMessageParam {
  // Round-trip assistant tool_calls — same reason as codex-transport's
  // toOaiMessage. The downstream anthropic-client converts ChatCompletion
  // tool_calls into Anthropic SDK tool_use blocks; without this, prior
  // tool-using turns surface as orphan tool_results and the API rejects
  // the request. Drops tool_calls would break canonical chat for any
  // provider whose history includes a tool turn.
  // A row's own thinking blocks go back as `_thinking`, which
  // anthropic-client/request.ts puts first in the assistant message.
  const thinking = m.role === "assistant" && Array.isArray(m.reasoningPayload) ? { _thinking: m.reasoningPayload } : {};
  if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: m.content || null,
      tool_calls: m.toolCalls.map(tc => ({
        id: tc.id,
        type: "function" as const,
        function: { name: tc.name, arguments: tc.arguments },
      })),
      ...thinking,
    } as ChatCompletionMessageParam;
  }
  if (m.role === "assistant") return { role: "assistant", content: m.content, ...thinking } as ChatCompletionMessageParam;
  if (m.role === "user" && m.images && m.images.length > 0) {
    // Build OpenAI vision multi-part content (text + image_url base64).
    // anthropic-client/request.ts converts these to Anthropic's `image`
    // content blocks at request time — same wire shape used by the
    // legacy run-anthropic path, so vision quality on Sonnet/Opus is
    // unchanged.
    return { role: "user", content: imagesToOpenAIParts(m.content, m.images) } as ChatCompletionMessageParam;
  }
  if (m.role === "system" || m.role === "user") {
    return { role: m.role, content: m.content } as ChatCompletionMessageParam;
  }
  // tool
  return {
    role: "tool",
    tool_call_id: m.toolCallId ?? "tc-unknown",
    content: m.content,
  } as ChatCompletionMessageParam;
}

function scrub(s: string): string {
  if (!s) return s;
  return s
    .replace(/sk-ant-[a-zA-Z0-9_\-]+/g, "[REDACTED_API_KEY]")
    .replace(/sk-ant-oat[a-zA-Z0-9_\-]+/g, "[REDACTED_OAUTH]")
    .replace(/oauth:[a-zA-Z0-9_\-\.]+/g, "[REDACTED_OAUTH]")
    .replace(/Bearer\s+[a-zA-Z0-9_\-\.]+/gi, "Bearer [REDACTED]");
}

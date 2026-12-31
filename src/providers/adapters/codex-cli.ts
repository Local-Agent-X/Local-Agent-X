/**
 * Codex CLI adapter — wraps the Codex Responses API stream
 * (codex-client.streamCodexResponse). Subscription auth via JWT, separate
 * wire format from OpenAI Chat Completions (uses /v1/responses with
 * encrypted reasoning items and a `previousResponseId` chain).
 *
 * Reasoning items are forwarded as `reasoning` chunks (opaque payload).
 * The responseId is attached to the final `done` chunk so the caller
 * can thread it back via ProviderRequest.previousResponseId on the
 * next turn — keeps the encrypted reasoning chain alive without
 * resending it as plaintext.
 */

import { BaseAdapter } from "../adapter/base-adapter.js";
import { STREAM_CLOSED_STOP, type ProviderRequest, type StreamChunk } from "../adapter/types.js";
import { streamCodexResponse } from "../../codex-client/index.js";
import type { CodexStreamYield } from "../../codex-client/types.js";
import { toCodexTools } from "../shared/tool-shape.js";
import { clampNoneForCloud } from "../reasoning-effort.js";
import { providerErrorFieldsOf } from "../../provider-error.js";
import { PROVIDER_SEARCH_TOOL } from "../provider-web-search.js";
import { driveServiceTier } from "../../drive-mode/index.js";

export class CodexCliAdapter extends BaseAdapter {
  readonly name = "codex-cli";

  async *stream(req: ProviderRequest): AsyncIterable<StreamChunk> {
    const codexTools = toCodexTools(req.tools);

    let inner;
    try {
      inner = streamCodexResponse({
        token: req.apiKey,
        model: req.model,
        messages: req.messages,
        systemPrompt: req.systemPrompt,
        tools: codexTools,
        temperature: req.temperature ?? undefined,
        // The Codex CLI has no "none" — clamp to its nearest depth.
        reasoningEffort: req.reasoningEffort === undefined ? undefined : clampNoneForCloud(req.reasoningEffort),
        previousResponseId: req.previousResponseId,
        sessionId: req.sessionId,
        toolChoice: req.toolChoice,
        signal: req.signal,
        serviceTier: driveServiceTier(req.sessionId, "codex"),
      });
    } catch (e) {
      yield { type: "error", message: (e as Error).message || "Codex stream error" };
      return;
    }

    yield* responsesChunks(inner, req.signal);
  }
}

/**
 * The Responses API's ending in the stop vocabulary the canonical loop reads:
 * "completed" is a clean end of turn; an incomplete reason ("max_output_tokens",
 * "content_filter") passes through, which is what the cut-off re-drive
 * (cut-off-turn.ts) keys on; no terminal event at all is STREAM_CLOSED_STOP.
 */
function doneStop(stopReason: string | undefined): string {
  if (!stopReason) return STREAM_CLOSED_STOP;
  return stopReason === "completed" ? "end_turn" : stopReason;
}

/** A Responses API stream (codex-client) as the provider stream chunks every
 *  adapter yields. Shared by the ChatGPT sign-in and xAI's Responses lane
 *  (xai-responses.ts), whose streams have the same shape. */
export async function* responsesChunks(inner: AsyncIterable<CodexStreamYield>, signal: AbortSignal | undefined): AsyncIterable<StreamChunk> {
  try {
    for await (const evt of inner) {
      if (signal?.aborted) {
        yield { type: "done", stopReason: "abort" };
        return;
      }

      switch (evt.type) {
        case "text":
          if (evt.delta) yield { type: "text", delta: evt.delta };
          break;
        case "reasoning_summary":
          // Live reasoning-summary delta → the standard `thinking` chunk the
          // canonical layer maps to a `reasoning_chunk` report.
          if (evt.delta) yield { type: "thinking", delta: evt.delta };
          break;
        case "tool_input":
          yield { type: "tool_input", name: evt.name };
          break;
        case "provider_search":
          yield { type: "mcp_activity", toolName: PROVIDER_SEARCH_TOOL, arguments: evt.arguments };
          break;
        case "tool_call":
          yield {
            type: "tool_call",
            id: evt.id,
            name: evt.name,
            arguments: evt.arguments,
          };
          break;
        case "reasoning":
          yield { type: "reasoning", item: evt.item };
          break;
        case "done":
          if (evt.usage) {
            yield {
              type: "usage",
              promptTokens: evt.usage.inputTokens,
              completionTokens: evt.usage.outputTokens,
              ...(evt.usage.cachedTokens !== undefined ? { cachedTokens: evt.usage.cachedTokens } : {}),
            };
          }
          // Surface any reasoning the inner generator collected at
          // wrap-up time but didn't stream as a separate event.
          for (const item of evt.reasoning || []) {
            yield { type: "reasoning", item };
          }
          yield { type: "done", stopReason: doneStop(evt.stopReason), responseId: evt.responseId };
          return;
      }
    }
  } catch (e) {
    // A refused request throws a ProviderHttpError (codex-client/fetch-once.ts).
    yield { type: "error", message: (e as Error).message || "Responses stream error", ...providerErrorFieldsOf(e) };
  }

}

export const codexCliAdapter = new CodexCliAdapter();

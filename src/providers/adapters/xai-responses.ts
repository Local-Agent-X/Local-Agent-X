/**
 * Grok's own web search. xAI runs it only on its Responses API
 * (api.x.ai/v1/responses), not on the Chat Completions API every other Grok
 * request uses, so a Grok turn that searches on its provider
 * (providers/provider-web-search.ts, lane "xai") is sent there instead. The
 * request is the one the ChatGPT sign-in sends (codex-client), with xAI's
 * address and bearer, and its stream is read the same way: xAI takes that body
 * as it is and streams the same item types. Checked live on the SuperGrok
 * sign-in (grok-4.7, 2026-12-02): two searches, a LAX tool call, its result
 * sent back, and the answer, in 3.3 s and 1.7 s.
 *
 * Only the wire changes: the turn, its history and its tools are the ones
 * openai-http.ts was given, so a step that does not search goes on over Chat
 * Completions as before.
 */
import { streamCodexResponse } from "../../codex-client/index.js";
import type { ProviderRequest, StreamChunk } from "../adapter/types.js";
import { searchesOnProvider } from "../provider-web-search.js";
import { clampNoneForCloud } from "../reasoning-effort.js";
import { toCodexTools } from "../shared/tool-shape.js";
import { responsesChunks } from "./codex-cli.js";
import { resolveReasoningParam } from "./openai-param-support.js";
import { cacheRoutingHeaders, isXaiEndpoint } from "./xai-cache-routing.js";

/** Does this request go to xAI's Responses API for Grok's own search? */
export function searchesOnXai(req: ProviderRequest): boolean {
  return isXaiEndpoint(req.baseURL) && searchesOnProvider("xai", req.tools.map((t) => t.name));
}

/** The request over xAI's Responses API, as the stream chunks every adapter yields. */
export async function* xaiResponsesStream(req: ProviderRequest): AsyncIterable<StreamChunk> {
  // The same reasoning decision as on Chat Completions: a model that takes no
  // reasoning settings (a -non-reasoning variant) gets none here either.
  const reasoning = resolveReasoningParam({ baseURL: req.baseURL, model: req.model, effort: req.reasoningEffort });
  const inner = streamCodexResponse({
    token: req.apiKey,
    model: req.model,
    messages: req.messages,
    systemPrompt: req.systemPrompt,
    tools: toCodexTools(req.tools),
    reasoningEffort: req.reasoningEffort === undefined ? undefined : clampNoneForCloud(req.reasoningEffort),
    sessionId: req.sessionId,
    toolChoice: req.toolChoice,
    signal: req.signal,
    searchLane: "xai",
    reasoning: reasoning.send,
    endpoint: {
      url: `${req.baseURL!.replace(/\/+$/, "")}/responses`,
      headers: {
        Authorization: `Bearer ${req.apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...cacheRoutingHeaders(req.baseURL, req.sessionId),
      },
    },
  });
  yield* responsesChunks(inner, req.signal);
}

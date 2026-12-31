/**
 * OpenAI HTTP adapter — covers the OpenAI Chat Completions wire format.
 * Same shape used by xAI, Gemini's OpenAI-compat endpoint, and any other
 * OpenAI-compatible provider; the dispatcher passes a custom baseURL.
 *
 * Behavior preserved from the in-line streaming logic that lived in
 * run-standard.ts: tool-call delta accumulation by index, reasoning_effort
 * opt-in on capable models, abort handling, "model doesn't support tools"
 * fallback for local providers.
 */

import { DEFAULT_TEMPERATURE } from "../../default-temperature.js";
import OpenAI, { type ClientOptions } from "openai";
import type { Stream } from "openai/streaming";
import { BaseAdapter } from "../adapter/base-adapter.js";
import { endOfStreamStop, type ProviderRequest, type StreamChunk } from "../adapter/types.js";
import { toOpenAITools } from "../shared/tool-shape.js";
import { hasNoToolSupport, markNoToolSupport, hasParamUnsupported, markParamUnsupported } from "../types.js";
import { createLogger } from "../../logger.js";
import { resolveReasoningParam } from "./openai-param-support.js";
import { isLocalOnlyMode, isLoopbackUrl } from "../../local-only-policy.js";
import { patientFetchInit } from "../../local-runtimes/patient-fetch.js";
import { cacheRoutingHeaders } from "./xai-cache-routing.js";
import { searchesOnXai, xaiResponsesStream } from "./xai-responses.js";
import { providerErrorFieldsOf, type ProviderErrorFields } from "../../provider-error.js";
import {
  isReasoningEffortRejection,
  isTemperatureRejection,
  isResponseFormatRejection,
  isMaxTokensRejection,
  isStreamOptionsRejection,
} from "./openai-param-rejections.js";
import { refuseCloudModelSend } from "../../session/private-session.js";

const logger = createLogger("providers.adapters.openai-http");

export function strictFetchFor(baseURL: string | undefined): ClientOptions["fetch"] {
  if (!isLocalOnlyMode() || !baseURL || !isLoopbackUrl(baseURL)) return undefined;
  return ((input: unknown, init?: unknown) => {
    const request = init as RequestInit;
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    return fetch(input as Parameters<typeof fetch>[0], { ...request, headers, redirect: "manual" });
  }) as unknown as NonNullable<ClientOptions["fetch"]>;
}

/** The SDK client for one request, refused first when a private chat's work
 *  would reach a model off this machine (session/private-session.ts). No
 *  baseURL is the SDK's own default, api.openai.com. */
function clientFor(req: ProviderRequest): OpenAI {
  refuseCloudModelSend("The chat model", { provider: req.baseURL && isLoopbackUrl(req.baseURL) ? "local" : "an OpenAI-compatible service", baseUrl: req.baseURL, model: req.model });
  const strictFetch = strictFetchFor(req.baseURL);
  return new OpenAI({ apiKey: req.apiKey, baseURL: req.baseURL, defaultHeaders: cacheRoutingHeaders(req.baseURL, req.sessionId), ...CLIENT_RETRY, fetchOptions: patientFetchInit(req.baseURL) as ClientOptions["fetchOptions"], ...(strictFetch ? { fetch: strictFetch } : {}) });
}

/**
 * The client makes one attempt per call and keeps no clock of its own. This
 * adapter's only caller streams through withTransportRetry
 * (canonical-loop/adapters/transport-retry.ts), which owns the retry; the SDK's
 * default 2 retries inside each of its attempts made one 429 up to 9 requests.
 * The SDK's timeout only bounds the wait for response headers, a wait the
 * turn loop's idle watchdog (turn-loop/idle-watchdog.ts) already bounds and
 * an operator can raise; the SDK has no off switch, so it is set to the
 * longest delay a Node timer takes.
 */
const CLIENT_RETRY: Pick<ClientOptions, "maxRetries" | "timeout"> = { maxRetries: 0, timeout: 2_147_483_647 };

interface ToolCallPiece { index?: number; id?: string; function?: { name?: string; arguments?: string } }

/**
 * Add one stream delta's tool-call pieces to the calls being assembled, by
 * their index. Returns the name of each call that received a piece of its
 * arguments: the model is still writing that call.
 */
function assembleToolCallPieces(toolBuf: { id: string; name: string; arguments: string }[], pieces: readonly ToolCallPiece[] | undefined): string[] {
  const writing: string[] = [];
  for (const tc of pieces ?? []) {
    if (tc.index === undefined) continue;
    while (toolBuf.length <= tc.index) toolBuf.push({ id: "", name: "", arguments: "" });
    const call = toolBuf[tc.index];
    if (tc.id) call.id = tc.id;
    if (tc.function?.name) call.name = tc.function.name;
    if (tc.function?.arguments) {
      call.arguments += tc.function.arguments;
      writing.push(call.name);
    }
  }
  return writing;
}

/** The canonical toolChoice in the Chat Completions tool_choice shape. Only
 *  meaningful when the request ships tools. */
function chatCompletionsToolChoice(toolChoice: ProviderRequest["toolChoice"]) {
  if (!toolChoice) return undefined;
  if (toolChoice === "auto" || toolChoice === "required") return toolChoice;
  // { type: "tool", name } → OpenAI wants { type: "function", function: { name } }
  if (toolChoice.type === "tool" && toolChoice.name) {
    return { type: "function" as const, function: { name: toolChoice.name } };
  }
  return undefined;
}

/** Read one Chat Completions reply off the wire as StreamChunks, through its
 *  closing `done` (or `error`). `startedAt` is when its request was sent. */
async function* readCompletionStream(stream: Stream<OpenAI.Chat.ChatCompletionChunk>, signal: AbortSignal | undefined, startedAt: number): AsyncIterable<StreamChunk> {
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let firstTokenMs: number | undefined;
  let stopReason = ""; // the wire's finish_reason, once it sends one (endOfStreamStop)
  const toolBuf: { id: string; name: string; arguments: string }[] = [];

  try {
    for await (const chunk of stream) {
      if (signal?.aborted) {
        stream.controller.abort();
        stopReason = "abort";
        break;
      }
      const choice = chunk.choices[0];
      if (choice?.finish_reason) stopReason = choice.finish_reason;
      // Usage rides its own trailing chunk (choices: []) when
      // stream_options.include_usage is set — read it before the no-delta
      // `continue` below, which would otherwise drop it.
      if (chunk.usage) {
        promptTokens += chunk.usage.prompt_tokens || 0;
        completionTokens += chunk.usage.completion_tokens || 0;
        cachedTokens += chunk.usage.prompt_tokens_details?.cached_tokens || 0;
      }
      const delta = choice?.delta;
      if (!delta) continue;

      // Reasoning models (Grok, gpt-oss, DeepSeek R1, etc.)
      // stream their chain-of-thought in a separate delta field —
      // `reasoning` on some endpoints, `reasoning_content` on DeepSeek-style.
      const deltaExt = delta as { reasoning?: string; reasoning_content?: string };
      const reasoningDelta = deltaExt.reasoning ?? deltaExt.reasoning_content;
      // Time-to-first-token: the first delta that carries anything the model
      // produced. Prompt processing ends here, so on a local runtime this is
      // the prefill cost of THIS request (a cache hit is tens of ms, a cold
      // prefix is seconds).
      if (firstTokenMs === undefined && (delta.content || delta.tool_calls || reasoningDelta)) {
        firstTokenMs = Date.now() - startedAt;
      }

      if (delta.content) {
        yield { type: "text", delta: delta.content };
      }

      // Surface reasoning as `thinking` so callers can render it distinct
      // from the final answer (or fall back to showing it as content when
      // no final answer ever lands).
      if (typeof reasoningDelta === "string" && reasoningDelta.length > 0) {
        yield { type: "thinking", delta: reasoningDelta };
      }

      for (const name of assembleToolCallPieces(toolBuf, delta.tool_calls)) yield { type: "tool_input", name };
    }
  } catch (e) {
    yield { type: "error", message: (e as Error).message || "OpenAI stream error", ...providerErrorFieldsOf(e) };
    return;
  }

  for (const tc of toolBuf) {
    if (tc.id || tc.name) {
      yield { type: "tool_call", id: tc.id, name: tc.name, arguments: tc.arguments };
    }
  }

  if (promptTokens || completionTokens) {
    yield { type: "usage", promptTokens, completionTokens, cachedTokens };
  }
  // Nothing came and no finish_reason closed it: the stream dropped, which
  // the turn's transport retry re-sends (transport-retry.ts invariant 7).
  yield { type: "done", stopReason: endOfStreamStop(stopReason, firstTokenMs !== undefined), ...(firstTokenMs !== undefined ? { firstTokenMs } : {}) };
}

/**
 * What a request that failed says. The SDK calls every request fetch gave up
 * on "Connection error." and keeps fetch's own words in the cause: alone, that
 * reads as nothing known, and a connection reset ended the turn at once where
 * the other providers' was waited out. A refusal on this machine keeps the
 * short form: it is told by its field, and must fail fast.
 */
function requestFailureWords(e: Error, fields: ProviderErrorFields): string {
  const said = e.message || "OpenAI stream error";
  if (fields.statusCode !== undefined || fields.refusedOnLoopback) return said;
  const cause = (e.cause as Error | undefined)?.message;
  return cause ? `${said} (${cause})` : said;
}

export class OpenAIHttpAdapter extends BaseAdapter {
  readonly name: string = "openai-http";

  async *stream(req: ProviderRequest): AsyncIterable<StreamChunk> {
    // A Grok step that searches on Grok's own search: xAI runs it only on its
    // Responses API (xai-responses.ts).
    if (searchesOnXai(req)) { yield* xaiResponsesStream(req); return; }
    const client = clientFor(req);
    const useTools = !hasNoToolSupport(req.baseURL, req.model);
    // Whether to send reasoning_effort, and with what value — one decision,
    // in openai-param-support.ts. Includes "none" (thinking off) for the
    // local runtimes measured to accept it.
    const reasoning = resolveReasoningParam({ baseURL: req.baseURL, model: req.model, effort: req.reasoningEffort });
    const reasoningCapable = reasoning.send;
    // o-series models reject a non-default temperature; once we've learned a
    // (baseURL, model) does, omit the field up front so the first call skips
    // the failed round-trip.
    const temperatureAllowed = !hasParamUnsupported(req.baseURL, req.model, "temperature");
    const streamUsageAllowed = !hasParamUnsupported(req.baseURL, req.model, "stream_options");
    // Structured output only when the caller asked for it AND this
    // (baseURL, model) hasn't already rejected the param.
    const responseFormatAllowed =
      !!req.responseFormat && !hasParamUnsupported(req.baseURL, req.model, "response_format");
    // Output-token cap: exactly the one the caller decided (local-cap.ts
    // owns that decision, the local runaway default included); none → none.
    const resolvedMaxTokens = req.maxTokens;
    const maxTokensAllowed =
      resolvedMaxTokens !== undefined && !hasParamUnsupported(req.baseURL, req.model, "max_tokens");

    const openaiToolChoice = useTools ? chatCompletionsToolChoice(req.toolChoice) : undefined;

    // Single source of truth for the create() body. Each retry branch flips
    // exactly one include-flag off rather than re-specifying the whole body,
    // so the params can't drift between the initial call and a self-heal.
    // When includeTemperature is false we OMIT the field entirely (the API
    // falls back to its own default) instead of sending a value.
    // The body of the attempt that went through, for the turn trace: after a
    // self-heal retry this is the RETRY's body, i.e. what the server accepted.
    let sentParams: Record<string, unknown> | null = null;
    const buildParams = (opts: {
      includeTools: boolean;
      includeReasoningEffort: boolean;
      includeTemperature: boolean;
      includeResponseFormat: boolean;
      includeMaxTokens: boolean;
      includeStreamUsage: boolean;
    }) => (sentParams = {
      model: req.model,
      messages: [
        { role: "system" as const, content: req.systemPrompt },
        ...req.messages,
      ],
      ...(opts.includeTools ? { tools: toOpenAITools(req.tools) } : {}),
      ...(opts.includeTools && openaiToolChoice ? { tool_choice: openaiToolChoice } : {}),
      ...(opts.includeTemperature && req.temperature !== null ? { temperature: req.temperature ?? DEFAULT_TEMPERATURE } : {}),
      ...(opts.includeTemperature && req.topP !== undefined ? { top_p: req.topP } : {}),
      ...(req.presencePenalty !== undefined ? { presence_penalty: req.presencePenalty } : {}),
      ...(opts.includeMaxTokens && resolvedMaxTokens !== undefined
        ? { max_tokens: resolvedMaxTokens }
        : {}),
      stream: true as const,
      ...(opts.includeStreamUsage ? { stream_options: { include_usage: true } } : {}),
      // Cast: the installed SDK's ReasoningEffort union predates "minimal",
      // which the API accepts on gpt-5-class models.
      ...(opts.includeReasoningEffort
        ? { reasoning_effort: reasoning.value as "low" | "medium" | "high" }
        : {}),
      // OpenAI structured-output wire shape. Guarded by responseFormatAllowed,
      // so req.responseFormat is always set when this branch is included.
      ...(opts.includeResponseFormat && req.responseFormat
        ? {
            response_format: {
              type: "json_schema" as const,
              json_schema: {
                name: req.responseFormat.name,
                schema: req.responseFormat.schema,
                ...(req.responseFormat.strict !== undefined ? { strict: req.responseFormat.strict } : {}),
              },
            },
          }
        : {}),
    });

    const startedAt = Date.now();
    let stream;
    try {
      stream = await client.chat.completions.create(
        buildParams({
          includeTools: useTools,
          includeReasoningEffort: reasoningCapable,
          includeTemperature: temperatureAllowed,
          includeResponseFormat: responseFormatAllowed,
          includeMaxTokens: maxTokensAllowed,
          includeStreamUsage: streamUsageAllowed,
        }),
        { signal: req.signal || undefined },
      ).catch(async (err: Error) => {
        // Same-provider self-heal: when a 400 names exactly one param we sent,
        // remember it so the next call skips the param, then retry THIS call
        // once with that single knob turned off (everything else unchanged).
        // Only one retry — if the retried call 400s on a different param, that
        // error propagates, same as before. Every unrelated error re-throws.
        const retry = (opts: {
          includeTools: boolean;
          includeReasoningEffort: boolean;
          includeTemperature: boolean;
          includeResponseFormat: boolean;
          includeMaxTokens: boolean;
          includeStreamUsage: boolean;
        }) =>
          client.chat.completions.create(buildParams(opts), { signal: req.signal || undefined });

        // "Does not support tools" — some Ollama models (llama3, qwen2, etc.)
        // reject the `tools` field entirely. Trigger on the error string
        // regardless of baseURL; harmless for providers that DO support tools
        // (they never emit it). Chat-only retry also drops tool_choice.
        if (useTools && err.message?.includes("does not support tools")) {
          markNoToolSupport(req.baseURL, req.model);
          logger.info(`model ${req.model} doesn't support tools — switching to chat-only`);
          return retry({
            includeTools: false,
            includeReasoningEffort: reasoningCapable,
            includeTemperature: temperatureAllowed,
            includeResponseFormat: responseFormatAllowed,
            includeMaxTokens: maxTokensAllowed,
            includeStreamUsage: streamUsageAllowed,
          });
        }
        // reasoning_effort 400 — only when WE sent the param and the server
        // named that exact parameter.
        if (reasoningCapable && isReasoningEffortRejection(err.message)) {
          markParamUnsupported(req.baseURL, req.model, "reasoning_effort");
          logger.info(`model ${req.model} rejected reasoning_effort — retrying without it`);
          return retry({
            includeTools: useTools,
            includeReasoningEffort: false,
            includeTemperature: temperatureAllowed,
            includeResponseFormat: responseFormatAllowed,
            includeMaxTokens: maxTokensAllowed,
            includeStreamUsage: streamUsageAllowed,
          });
        }
        // temperature 400 — o-series models reject a non-default temperature.
        // Only when WE actually sent it; retry omitting the field.
        if (temperatureAllowed && isTemperatureRejection(err.message)) {
          markParamUnsupported(req.baseURL, req.model, "temperature");
          logger.info(`model ${req.model} rejected temperature — retrying without it`);
          return retry({
            includeTools: useTools,
            includeReasoningEffort: reasoningCapable,
            includeTemperature: false,
            includeResponseFormat: responseFormatAllowed,
            includeMaxTokens: maxTokensAllowed,
            includeStreamUsage: streamUsageAllowed,
          });
        }
        // response_format 400 — some OpenAI-compatible servers don't support
        // the json_schema wire param. Only when WE actually sent it AND the
        // server said "not supported" (schema-validation 400s fall through
        // and propagate — see isResponseFormatRejection). Structured output
        // is best-effort by contract, so retry omitting the field.
        if (responseFormatAllowed && isResponseFormatRejection(err.message)) {
          markParamUnsupported(req.baseURL, req.model, "response_format");
          logger.warn(`model ${req.model} rejected response_format — retrying without structured output`);
          return retry({
            includeTools: useTools,
            includeReasoningEffort: reasoningCapable,
            includeTemperature: temperatureAllowed,
            includeResponseFormat: false,
            includeMaxTokens: maxTokensAllowed,
            includeStreamUsage: streamUsageAllowed,
          });
        }
        // max_tokens 400 — the cap is a best-effort guard rail, so when a
        // server names the param as UNSUPPORTED (o-series wants
        // max_completion_tokens; some strict compat servers implement
        // neither), drop it and retry once. Value errors ("too large")
        // propagate — see isMaxTokensRejection.
        if (maxTokensAllowed && isMaxTokensRejection(err.message)) {
          markParamUnsupported(req.baseURL, req.model, "max_tokens");
          logger.info(`model ${req.model} rejected max_tokens — retrying without it`);
          return retry({
            includeTools: useTools,
            includeReasoningEffort: reasoningCapable,
            includeTemperature: temperatureAllowed,
            includeResponseFormat: responseFormatAllowed,
            includeMaxTokens: false,
            includeStreamUsage: streamUsageAllowed,
          });
        }
        // stream_options 400 — a strict OpenAI-compatible server that does not
        // implement the param. Usage is telemetry, never behaviour, so drop it
        // and retry once; the learned store keeps it off for this (baseURL,
        // model) afterwards.
        if (streamUsageAllowed && isStreamOptionsRejection(err.message)) {
          markParamUnsupported(req.baseURL, req.model, "stream_options");
          logger.info(`model ${req.model} rejected stream_options — retrying without usage reporting`);
          return retry({
            includeTools: useTools,
            includeReasoningEffort: reasoningCapable,
            includeTemperature: temperatureAllowed,
            includeResponseFormat: responseFormatAllowed,
            includeMaxTokens: maxTokensAllowed,
            includeStreamUsage: false,
          });
        }
        throw err;
      });
    } catch (e) {
      // The SDK's APIError carries the reply's status, headers (Retry-After,
      // x-ratelimit-reset-*) and error code; providerErrorFieldsOf reads them.
      const fields = providerErrorFieldsOf(e);
      yield { type: "error", message: requestFailureWords(e as Error, fields), ...fields };
      return;
    }

    if (sentParams) {
      const { messages: _messages, tools, response_format, ...rest } = sentParams as Record<string, unknown> & {
        tools?: Array<{ function?: { name?: string } }>;
        response_format?: { json_schema?: { name?: string } };
      };
      yield {
        type: "request_sent",
        params: {
          ...rest,
          ...(tools ? { tools: tools.map((t) => t.function?.name ?? "?") } : {}),
          ...(response_format ? { response_format: response_format.json_schema?.name ?? "json_schema" } : {}),
        },
      };
    }

    yield* readCompletionStream(stream, req.signal, startedAt);
  }
}

export const openaiHttpAdapter = new OpenAIHttpAdapter();

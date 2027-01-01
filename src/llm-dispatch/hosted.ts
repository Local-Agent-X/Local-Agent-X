/**
 * Hosted-provider leg of llm-dispatch: how to call Anthropic, OpenAI, xAI,
 * Codex, Gemini, Ollama's cloud and a custom endpoint for a short, single-shot
 * completion.
 *
 * Split out of llm-dispatch.ts, same as ollama.ts before it.
 * Cohesive on its own: llm-dispatch.ts decides WHICH provider and WHICH model,
 * this file knows how each provider's wire actually works — credential
 * resolution, request shape, vision content blocks, error handling. The seam is
 * one-way: llm-dispatch.ts imports these, nothing here imports back.
 *
 * Every function keeps the module's contract — returns `null` on any failure
 * (network, auth, non-OK HTTP, parse error), never throws.
 *
 * Every Anthropic credential, API key or subscription, goes through the
 * canonical client (anthropic-client), which owns that request and its reader.
 */

import { promptCutToFit } from "./prompt-fit.js";
import { readLiveStream, type StreamLiveness } from "./stream-liveness.js";
import { resolveCredential } from "../auth/resolve.js";
import { isMaxTokensRejection } from "../providers/adapters/openai-param-rejections.js";
import { resolveBaseURL } from "../providers/registry.js";
import { getSetting } from "../settings.js";
import { localProviderDecision } from "../local-only-policy.js";
import type { ProviderId } from "../providers/provider-ids.js";
import { usesXaiResponses } from "../providers/xai-models.js";
import { anthropicStreamText, codexStreamText, responsesStreamText } from "./stream-text.js";
import type { ProviderRequest } from "../providers/adapter/types.js";
import { createLogger } from "../logger.js";
import { readErrorBody } from "../provider-error.js";
import { detectMime } from "../tools/shared/image-binary-meta.js";
import { refuseCloudModelSend } from "../session/private-session.js";

// Same channel name as llm-dispatch.ts: these lines were emitted under
// "[llm-dispatch]" before the split and callers grep for them.
const logger = createLogger("llm-dispatch");

/** An image's media type, read from its leading bytes: a camera frame is JPEG, a
 *  screenshot PNG, and the Anthropic API rejects an image whose declared type is not
 *  what its bytes are. Unrecognized bytes keep the old default, PNG. */
export function imageMediaType(base64: string): "image/png" | "image/jpeg" | "image/webp" | "image/gif" {
  const mime = detectMime(Buffer.from(base64.slice(0, 24), "base64"));
  return mime === "image/jpeg" || mime === "image/webp" || mime === "image/gif" ? mime : "image/png";
}

/** `provider` is the picker entry the credential comes from: "anthropic" (the
 *  subscription sign-in) or "anthropic-api" (a key saved in LAX). Never
 *  cross-resolved — the entry the user picked is the one that is billed. */
export async function callAnthropic(provider: "anthropic" | "anthropic-api", prompt: string, model: string, temperature: number, maxTokens: number, timeoutMs: number, rejectOAuth: boolean, images?: string[]): Promise<string | null> {
  try {
    const resolved = await resolveCredential(provider, { rejectOAuth });
    if (!resolved) return null;
    const token = resolved.credential;
    if (rejectOAuth && !token.startsWith("sk-ant-api")) return null;
    return await streamedAnthropicAnswer(token, prompt, model, temperature, maxTokens, timeoutMs, images);
  } catch (e) {
    logger.warn(`anthropic call threw: ${(e as Error).message}`);
    return null;
  }
}

/** Single-shot completion over the canonical Anthropic client, which owns the
 *  transport for every credential: an API key goes out as x-api-key, a
 *  subscription credential never as a bare Bearer fetch. Pass the credential
 *  UNSTRIPPED, since the client tells the two apart by its shape. */
async function streamedAnthropicAnswer(token: string, prompt: string, model: string, temperature: number, maxTokens: number, timeoutMs: number, images?: string[]): Promise<string | null> {
  const ac = new AbortController();
  const abortTimer = setTimeout(() => ac.abort(), timeoutMs);
  let raceTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { streamAnthropicResponse } = await import("../anthropic-client/index.js");
    // OpenAI-style image_url parts; convertUserContent (anthropic-client) maps
    // them to Anthropic image blocks. No images → bare string, byte-identical.
    const content = images && images.length > 0
      ? [
          ...images.map((data) => ({ type: "image_url", image_url: { url: `data:${imageMediaType(data)};base64,${data}` } })),
          { type: "text", text: prompt },
        ]
      : prompt;
    const run = (async () => {
      const text = await anthropicStreamText(streamAnthropicResponse({
        // Without an explicit maxTokens the client defaults to the model's
        // full output budget (64k on Haiku) — dispatch callers pass tight
        // caps (200 for classifiers/rerank).
        token, model, temperature, maxTokens,
        // The answer, not a reasoning pass, which would spend a tight cap
        // thinking; the client applies both per model.
        disableThinking: true, effort: "low",
        messages: [{ role: "user", content } as never],
        systemPrompt: "", tools: [], signal: ac.signal,
      }), { signal: ac.signal });
      return text || null;
    })().catch((e: Error) => {
      logger.warn(`anthropic call threw: ${e.message}`);
      return null;
    });
    // The claude CLI doesn't reliably honor abort signals (cold spawns can
    // hang 30-60s past abort) — race a wallclock so the documented timeoutMs
    // holds no matter what the subprocess does.
    const wallclock = new Promise<null>((resolve) => {
      raceTimer = setTimeout(() => resolve(null), timeoutMs);
    });
    return await Promise.race([run, wallclock]);
  } catch (e) {
    logger.warn(`anthropic call threw: ${(e as Error).message}`);
    return null;
  } finally {
    clearTimeout(abortTimer);
    if (raceTimer) clearTimeout(raceTimer);
  }
}

/** A side call's one user message on the OpenAI shape: the images, then the text. */
function openAIUserContent(prompt: string, images: string[] | undefined) {
  if (!images || images.length === 0) return prompt;
  return [
    ...images.map((data) => ({ type: "image_url" as const, image_url: { url: `data:${imageMediaType(data)};base64,${data}` } })),
    { type: "text" as const, text: prompt },
  ];
}

// OpenAI Chat Completions wire format — shared by OpenAI proper and every
// OpenAI-compatible endpoint (xAI's api.x.ai/v1 is byte-identical). One body,
// one parse, one error shape; the two callers differ only by credential id,
// baseURL, and log label. callOpenAI/callXai stay as named wrappers so the
// dispatch switch reads the same as the other providers.
export async function callOpenAICompatible(
  label: string,
  credentialProvider: ProviderId | null,
  baseURL: string,
  prompt: string, model: string, temperature: number, maxTokens: number, timeoutMs: number,
  responseFormat?: ProviderRequest["responseFormat"],
  explicitApiKey?: string,
  images?: string[],
  /** "none" asks a thinking model to answer without a reasoning pass. LM Studio
   *  honours it (qwen3.6-27b: 19 tokens in 0.5s instead of 80 tokens of thinking
   *  and an empty answer, 2026-10-18); chat_template_kwargs.enable_thinking it
   *  ignores. "low" is the least a hosted reasoning model (gpt-5.x, grok-4) takes,
   *  now a dispatch runs on the chat model. Absent → the body is byte-identical
   *  to before. */
  reasoningEffort?: "none" | "low",
  /** A local runtime only: stream, and stop only when the model stops
   *  producing (stream-liveness.ts). */
  liveness?: StreamLiveness,
  /** The caller giving the call up. */
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const live = liveness ? new AbortController() : undefined;
    const resolved = credentialProvider ? await resolveCredential(credentialProvider) : null;
    const apiKey = explicitApiKey ?? resolved?.credential;
    if (!apiKey) return null;
    // Vision on the OpenAI wire shape: base64 image_url content blocks precede
    // the text (mirroring the Anthropic path). No images → content stays the bare
    // prompt string, so text dispatches produce a byte-identical body.
    const userContent = openAIUserContent(prompt, images);
    refuseCloudModelSend("Side work", { provider: credentialProvider ?? "local", baseUrl: baseURL, model });
    const send = (rf: ProviderRequest["responseFormat"], withMaxTokens = true) => {
      const limit = live ? live.signal : AbortSignal.timeout(timeoutMs);
      return fetch(`${baseURL}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model, temperature, ...(withMaxTokens ? { max_tokens: maxTokens } : {}),
          messages: [{ role: "user", content: userContent }],
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          // include_usage asks for the token counts on the last chunk, for
          // the prompt-fit check (prompt-fit.ts).
          ...(liveness ? { stream: true, stream_options: { include_usage: true } } : {}),
          // Structured output on the OpenAI wire shape. Absent → the body is
          // byte-identical to before responseFormat existed.
          ...(rf
            ? {
                response_format: {
                  type: "json_schema",
                  json_schema: {
                    name: rf.name,
                    schema: rf.schema,
                    ...(rf.strict !== undefined ? { strict: rf.strict } : {}),
                  },
                },
              }
            : {}),
        }),
        signal: signal ? AbortSignal.any([limit, signal]) : limit,
        ...(credentialProvider === null ? { redirect: "manual" as const } : {}),
      });
    };
    let res = await send(responseFormat);
    if (!res.ok && res.status === 400 && isMaxTokensRejection(await res.clone().text().catch(() => ""))) {
      // Newer OpenAI models take max_completion_tokens and 400 the whole request
      // on max_tokens. The cap is a guard rail, so retry once without it, as the
      // chat adapter does (providers/adapters/openai-http.ts).
      logger.info(`${label} ${model} rejected max_tokens — retrying once without it`);
      res = await send(responseFormat, false);
    }
    if (!res.ok && res.status === 400 && responseFormat) {
      // A 400 with response_format on board is very likely about it (param
      // unsupported, or the caller's schema). Structured output is documented
      // best-effort here, so surface the server's complaint and retry exactly
      // once without it — no persistent learning at this layer (the adapter
      // path owns that); second failure degrades to null as before.
      const snippet = (await readErrorBody(res)).text.slice(0, 200);
      logger.warn(`${label} HTTP 400 with response_format sent (${snippet}) — retrying once without structured output`);
      res = await send(undefined);
    }
    if (!res.ok) {
      logger.warn(`${label} call failed: HTTP ${res.status}`);
      return null;
    }
    let promptTokens: number | undefined;
    const usageOf = (o: { usage?: { prompt_tokens?: number } }) => { promptTokens = o.usage?.prompt_tokens; };
    let text: string;
    if (liveness && live) {
      text = await readLiveStream(res, "openai", liveness, live, (final) => usageOf(final));
    } else {
      const data = await res.json() as { choices?: Array<{ message?: { content?: string } }>; usage?: { prompt_tokens?: number } };
      usageOf(data);
      text = data.choices?.[0]?.message?.content ?? "";
    }
    if (promptCutToFit(model, promptTokens) !== null) return null;
    return text || null;
  } catch (e) {
    logger.warn(`${label} call threw: ${(e as Error).message}`);
    return null;
  }
}

/** A hosted provider's API base, from the provider registry that owns it.
 *  Neither of these reads the context a local or custom provider needs. */
const fixedBaseURL = (id: "openai" | "xai"): string => resolveBaseURL(id, { ollamaUrl: "" }) ?? "";

export function callOpenAI(prompt: string, model: string, temperature: number, maxTokens: number, timeoutMs: number, images?: string[], responseFormat?: ProviderRequest["responseFormat"], reasoningEffort?: "low"): Promise<string | null> {
  return callOpenAICompatible("openai", "openai", fixedBaseURL("openai"), prompt, model, temperature, maxTokens, timeoutMs, responseFormat, undefined, images, reasoningEffort);
}

export function callXai(prompt: string, model: string, temperature: number, maxTokens: number, timeoutMs: number, images?: string[], responseFormat?: ProviderRequest["responseFormat"], reasoningEffort?: "low"): Promise<string | null> {
  // xAI exposes an OpenAI-compatible endpoint at api.x.ai/v1; the OpenAI body
  // works unchanged. Auth comes from env XAI_API_KEY or the secrets store (the
  // chat path stores it there). Without this, every background classifier
  // (identity-extract, claim-verify, intent-classifier, …) silently no-ops for
  // xAI users — classify-with-llm hits the xAI fallback that returns null
  // before reaching this dispatcher.
  if (usesXaiResponses(fixedBaseURL("xai"), model)) return callXaiResponses(prompt, model, timeoutMs, images);
  return callOpenAICompatible("xai", "xai", fixedBaseURL("xai"), prompt, model, temperature, maxTokens, timeoutMs, responseFormat, undefined, images, reasoningEffort);
}

/** Grok 5 and later, over xAI's Responses API: the chat's own stream, read to
 *  its end. No output cap and no response_format there (xai-responses.ts): the
 *  caller's prompt asks for the shape, as it does on Codex below. */
async function callXaiResponses(prompt: string, model: string, timeoutMs: number, images?: string[]): Promise<string | null> {
  try {
    const resolved = await resolveCredential("xai");
    if (!resolved) return null;
    const { xaiResponsesStream } = await import("../providers/adapters/xai-responses.js");
    const signal = AbortSignal.timeout(timeoutMs);
    const text = await responsesStreamText(xaiResponsesStream({
      apiKey: resolved.credential, baseURL: fixedBaseURL("xai"), model, reasoningEffort: "low",
      messages: [{ role: "user", content: openAIUserContent(prompt, images) }],
      systemPrompt: "", tools: [], signal,
    }), signal);
    return text || null;
  } catch (e) {
    logger.warn(`xai call threw: ${(e as Error).message}`);
    return null;
  }
}

/** The providers reached on the OpenAI wire at an address that is not fixed
 *  in the registry alone: Gemini's compatibility endpoint, Ollama's cloud, and
 *  the endpoint a user typed in. */
export const OPENAI_COMPAT_DISPATCH = ["gemini", "ollama-cloud", "custom"] as const;
export type OpenAICompatDispatchProvider = typeof OPENAI_COMPAT_DISPATCH[number];

/** Where a chat on `provider` is sent, and with what key: the same answer the
 *  chat adapter gets (canonical-loop/adapters/openai-compat/resolve-target.ts).
 *  Null when it is not set up: no custom address, or Ollama's cloud not read yet. */
async function openAICompatTarget(provider: OpenAICompatDispatchProvider): Promise<{ baseURL: string; apiKey?: string } | null> {
  if (provider === "ollama-cloud") {
    const { getCloudOllamaCallTarget } = await import("../ollama-cloud.js");
    return getCloudOllamaCallTarget();
  }
  const customBaseURL = provider === "custom" ? getSetting<string>("customBaseUrl") || undefined : undefined;
  const baseURL = resolveBaseURL(provider, { ollamaUrl: "", customBaseURL });
  return baseURL ? { baseURL } : null;
}

/**
 * Gemini, Ollama's cloud or a custom endpoint, on the OpenAI wire. Without
 * this every side call on them returned nothing: no conversation summary, no
 * memory written from a chat, no review of the work.
 */
export async function callOpenAICompatProvider(provider: OpenAICompatDispatchProvider, prompt: string, model: string, temperature: number, maxTokens: number, timeoutMs: number, images?: string[], reasoningEffort?: "low"): Promise<string | null> {
  const target = await openAICompatTarget(provider);
  if (!target) {
    logger.warn(`${provider} is not set up for side calls: no endpoint`);
    return null;
  }
  // Strict local-only: only a custom endpoint on this machine, as for chat.
  if (!localProviderDecision(provider, undefined, target.baseURL).allowed) return null;
  // Gemini's address ends in a slash; the path below brings its own.
  return callOpenAICompatible(provider, provider, target.baseURL.replace(/\/+$/, ""), prompt, model, temperature, maxTokens, timeoutMs, undefined, target.apiKey, images, reasoningEffort);
}

export async function callCodex(prompt: string, model: string, temperature: number, timeoutMs: number, images?: string[]): Promise<string | null> {
  // Codex is a ChatGPT-subscription OAuth token, not an API key — it goes
  // through the canonical streaming client (the same one chat and
  // classify-with-llm use), not a raw fetch. Accumulate the streamed text into
  // a single completion. maxTokens has no equivalent here; extraction/vision
  // outputs are short, so we read the stream to completion.
  try {
    const resolved = await resolveCredential("codex");
    if (!resolved) return null;
    const { streamCodexResponse } = await import("../codex-client/index.js");
    // OpenAI-style image_url parts; convertMessagesToInput (codex-message-convert)
    // maps them to the Responses-API `input_image` shape the codex endpoint reads.
    const content = images && images.length > 0
      ? [
          ...images.map((data) => ({ type: "image_url", image_url: { url: `data:${imageMediaType(data)};base64,${data}` } })),
          { type: "text", text: prompt },
        ]
      : prompt;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const text = await codexStreamText(streamCodexResponse({
        token: resolved.credential, model, temperature,
        // A short answer: the client's chat default "medium" is a reasoning pass
        // for nothing (the classifier's Codex leg says the same).
        reasoningEffort: "low",
        messages: [{ role: "user", content } as never],
        systemPrompt: "", tools: [], signal: ac.signal,
      }), { signal: ac.signal });
      return text || null;
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    logger.warn(`codex call threw: ${(e as Error).message}`);
    return null;
  }
}

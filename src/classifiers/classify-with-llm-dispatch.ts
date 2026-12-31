/**
 * Per-provider dispatch for classifyWithLLM — pure extraction, split out of
 * classify-with-llm.ts when providerOverride landed. classify-with-llm.ts
 * keeps ownership of the options contract, provider/model resolution, the
 * wallclock race, and the try/catch/finally shape; this module owns ONLY "given
 * a resolved {provider, apiKey, model}, how do we actually call it": one branch
 * per provider (anthropic / codex / openai / ollama-or-local / xai, and the
 * OpenAI-compatible three: gemini / ollama-cloud / custom).
 *
 * Contract: resolveProviderCall is awaited ONCE by the caller and returns a
 * TAGGED result, not a bare Promise — `{ kind: "call", promise }` for the
 * caller to race against its wallclock timeout exactly as before, or
 * `{ kind: "skip" }` when no call happened (an unsupported provider, a local
 * cold-skip that already kicked a background warm, or a local busy-skip). A bare
 * `Promise<Promise<string|null> | null>` return type looks equivalent but
 * ISN'T: `await` transparently flattens nested promises (Promise/A+), so
 * `await resolveProviderCall(...)` would silently await the INNER call to
 * completion too — exactly the wallclock race this whole module exists to
 * avoid. The tagged object is not itself thenable, so it survives the await
 * unflattened.
 */
import { getRuntimeConfig } from "../config.js";
import { dispatchNumCtx, isModelResident, isServingChat, touchOpenAICompatModel, warmModel, whenChatIdle } from "../local-runtimes/residency.js";
import { lmStudioModelLoaded } from "../local-runtimes/local-runtime-slots.js";
import { JUDGMENT_LIVENESS } from "../llm-dispatch/stream-liveness.js";
import type { LLMProvider } from "../llm-dispatch.js";
import { localModelSizeBytes } from "../llm-dispatch/ollama.js";
import { anthropicStreamText, codexStreamText } from "../llm-dispatch/stream-text.js";
import type { Logger } from "../logger.js";

// Budgets below this cold-skip a non-resident local model instead of
// dispatching: a cold model load measured 16.5s on this box (2026-07), so a
// shorter wallclock would only burn out waiting for it. At/above 20s the
// caller can sit through the load and still get a real verdict — compaction
// (30s), the scenario judge (20s), and other long-budget callers keep their
// pre-cold-skip behavior (and their call's keep_alive warms the model for
// every short-budget caller that follows). Sole owner now that the per-provider
// branches moved here — classify-with-llm.ts no longer references it.
const COLD_SKIP_MAX_BUDGET_MS = 20_000;

/**
 * Which providers a build judgment waits on by stream. Hosted APIs answer a
 * judgment in seconds and fail loudly (HTTP status, rate limit), so their
 * fixed per-call limit stays; only a model on this machine is slow enough to
 * need the stream watched. A Record so a new provider fails to compile until
 * someone decides its row.
 */
export const JUDGMENT_STREAMS: Record<LLMProvider, boolean> = {
  ollama: true,
  local: true,
  anthropic: false,
  "anthropic-api": false,
  openai: false,
  xai: false,
  codex: false,
  gemini: false,
  "ollama-cloud": false,
  custom: false,
};


export interface ProviderCallInput {
  provider: string;
  apiKey: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  role: "review" | "routing";
  maxChars: number;
  maxTokens: number;
  timeoutMs: number;
  defaultTimeoutMs: number;
  linkedSignal: AbortSignal;
  /** The caller's own cancellation, when it gave one: a call to a local model
   *  is dropped at the runtime too, so what comes next does not wait behind it. */
  callerSignal?: AbortSignal;
  certifiedLocalTarget: Awaited<ReturnType<typeof import("../providers/background-model.js").resolveBackgroundModel>>["certifiedLocalTarget"];
  /** The runtime serving the local chat model, when the classifier runs on it. */
  chatRuntime?: Awaited<ReturnType<typeof import("../providers/background-model.js").resolveBackgroundModel>>["chatRuntime"];
  logger: Logger;
  /** A build's judgment: on a local model it waits for the model to be free
   *  and loaded, never skips, and streams (stream-liveness.ts). */
  buildJudgment?: boolean;
}

export type ProviderCallResult =
  | { kind: "call"; promise: Promise<string | null> }
  | { kind: "skip" };

const callResult = (promise: Promise<string | null>): ProviderCallResult => ({ kind: "call", promise });
const SKIP: ProviderCallResult = { kind: "skip" };

export async function resolveProviderCall(input: ProviderCallInput): Promise<ProviderCallResult> {
  const {
    provider, apiKey, model, systemPrompt, userPrompt, role,
    maxChars, maxTokens, timeoutMs, defaultTimeoutMs, linkedSignal, certifiedLocalTarget, chatRuntime, logger,
  } = input;
  const givenUpBy = input.callerSignal ? { signal: input.callerSignal } : {};
  const liveness = input.buildJudgment && JUDGMENT_STREAMS[provider as LLMProvider] ? JUDGMENT_LIVENESS : undefined;

  // Per-provider call. Each branch uses the same client the main chat
  // agent uses, so auth automatically just works (CLI OAuth for Anthropic,
  // subscription bearer for Codex, API key for standard OpenAI, localhost
  // for Ollama). An unrouted provider falls through: the caller treats null
  // as "no classifier available" and proceeds with its fallback.
  if (provider === "anthropic" || provider === "anthropic-api") {
    return callResult((async () => {
      const { streamAnthropicResponse } = await import("../anthropic-client/index.js");
      const { resolveWrappedDirectToken } = await import("../anthropic-client/oauth-direct.js");
      // Classifier calls take the direct-HTTP path when a subscription token
      // resolves — the shared-CLI warm pool serialized ~8 classifiers/turn and
      // nulled the intent verdict. disableThinking + no tools keep it cheap.
      // The API-key entry carries its own key and nothing else: a subscription
      // token the box also holds must not run (and be billed as) its work.
      const token = provider === "anthropic" ? (await resolveWrappedDirectToken()) ?? apiKey : apiKey;
      const stream = streamAnthropicResponse({
        token, model,
        messages: [{ role: "user", content: userPrompt } as never],
        systemPrompt,
        temperature: 0,
        disableThinking: true,
        // A routing verdict runs on the chat model, and Opus 5.5 / Fable 5 think
        // whatever disableThinking says: low effort keeps it inside the budget.
        ...(role === "review" ? {} : { effort: "low" as const }),
        signal: linkedSignal,
      });
      // No maxTokens: a review runs on the chat model, which may think whatever
      // disableThinking says, and thinking is spent from the same cap, so the
      // derived budget could go to reasoning and leave no answer. The reader's
      // maxChars cut bounds the call instead. A failed or cut request throws
      // (stream-text.ts), so the caller falls back to its regex verdict.
      return anthropicStreamText(stream, { maxChars, signal: linkedSignal });
    })());
  } else if (provider === "codex") {
    return callResult((async () => {
      const { streamCodexResponse } = await import("../codex-client/index.js");
      // Same abort signal the anthropic branch hands its stream. Without it
      // a classifier that lost the wallclock race (42x `wallclock timeout
      // at 1500..4000ms (provider=codex)` in one night's server.log) left
      // its stream running to completion — a full reasoning pass whose
      // answer had already been discarded, billed against the Plus quota
      // (21x `429 usage_limit_reached` in the same log). streamCodexResponse
      // honors the signal: it cancels the fetch AND the body reader.
      //
      // Effort: the codex client defaults to the chat "medium". For a
      // yes/no verdict on gpt-5.4-mini inside a seconds-long budget that
      // reasoning pass is latency for nothing — and is what pushed those
      // calls past the wallclock in the first place (every evidenced
      // timeout ran on a budget <= DEFAULT_TIMEOUT_MS). "low" is accepted
      // by every gpt-5.x. Two kinds of caller keep the client default:
      // role "review" (the chat model, chosen BECAUSE output quality
      // matters — probe authoring, done-claim audit), and long-budget
      // callers that pass no tier but bought the time for a considered
      // answer — scenario-step-planner 10s, chunk-review-judgment 12s,
      // auto-build-advisor 18s, scenario-judge 20s (throws on unparseable),
      // compaction 30s (its summary is persisted over history). Budget is
      // the only signal those callers give us. (memory/extract.ts calls
      // dispatch() directly and never enters this branch.)
      const stream = streamCodexResponse({
        token: apiKey, model,
        messages: [{ role: "user", content: userPrompt } as never],
        systemPrompt,
        tools: [],
        sessionId: undefined,
        reasoningEffort: role === "review" || timeoutMs > defaultTimeoutMs ? undefined : "low",
        signal: linkedSignal,
      });
      // A stream that closed before the reply finished throws (stream-text.ts).
      return codexStreamText(stream, { maxChars, signal: linkedSignal });
    })());
  } else if (provider === "openai") {
    return callResult((async () => {
      const { dispatch } = await import("../llm-dispatch.js");
      return await dispatch({
        prompt: `${systemPrompt}\n\n---\n\n${userPrompt}`,
        provider: "openai",
        openaiModel: model,
        temperature: 0, maxTokens, timeoutMs,
      });
    })());
  } else if (provider === "ollama" || provider === "local") {
    // Cold-start fast-skip (2026-07): the first local call after idle pays
    // the model cold-load INSIDE our wallclock — 16.5s observed against
    // classifier budgets of 3s, where dispatching a non-resident model can
    // only ever time out. Short-budget callers degrade NOW exactly like
    // the wallclock-timeout path (null → caller's regex fallback) and kick
    // a background keep_alive warm so the next call runs hot. Long-budget
    // callers (>= COLD_SKIP_MAX_BUDGET_MS) can afford the load and proceed
    // as they always did. Residency unknown (unreachable / older runtime)
    // → proceed as before; the probe itself gets only a slice of the
    // budget so a hung /api/ps can never eat a sub-2s wallclock.
    // Busy-skip, the same shape for the other way a short call cannot fit: the
    // model is loaded but this process is streaming a chat request to it, and
    // the runtime would queue this call behind that request's prefill (30s+
    // on a 27B). Dispatching would only time out and leave a dead request in
    // the queue. Same budget line as the cold-skip.
    if (liveness) {
      // A judgment waits its turn: skipped, the build ran on its fixed rules.
      if (isServingChat(model)) logger.info(`build judgment waits: ${model} is serving a chat request`);
      try { await whenChatIdle(model, linkedSignal); } catch { return SKIP; }
    } else if (timeoutMs < COLD_SKIP_MAX_BUDGET_MS && isServingChat(model)) {
      logger.info(`busy-skip: ${model} is serving a chat request — a ${timeoutMs}ms call would wait behind it (provider=${provider})`);
      return SKIP;
    }
    // On the chat model, the call goes to the runtime serving chat. An
    // OpenAI-compatible one (LM Studio, vLLM) has no /api/ps to ask: no
    // cold-skip probe. LM Studio's model list says what it has loaded.
    const localRuntime = chatRuntime && !certifiedLocalTarget ? { ...chatRuntime, apiKey: apiKey || "ollama" } : undefined;
    if (localRuntime && localRuntime.kind !== "ollama") {
      return callResult((async () => {
        // A build's boss or worker model need not be the chat's, so it may
        // not be loaded: a judgment loads it first, as on Ollama below, so
        // the first-token window counts the answer and not the load.
        if (liveness && await lmStudioModelLoaded(localRuntime.endpointBaseUrl, model) === false) {
          logger.info(`build judgment loads ${model} before asking (provider=${provider})`);
          await touchOpenAICompatModel(localRuntime.chatBaseUrl, model);
        }
        const { dispatch } = await import("../llm-dispatch.js");
        return await dispatch({
          prompt: `${systemPrompt}\n\n---\n\n${userPrompt}`,
          provider: "ollama", ollamaModel: model, localRuntime,
          temperature: 0, maxTokens, timeoutMs, think: false, liveness, ...givenUpBy,
        });
      })());
    }
    const ollamaBase = certifiedLocalTarget?.kind === "ollama"
      ? certifiedLocalTarget.endpointBaseUrl.replace(/\/+$/, "")
      : (localRuntime?.endpointBaseUrl ?? getRuntimeConfig().ollamaUrl).replace(/\/+$/, "");
    if ((liveness || timeoutMs < COLD_SKIP_MAX_BUDGET_MS)
      && (!certifiedLocalTarget || certifiedLocalTarget.kind === "ollama")) {
      const probeMs = Math.min(2000, Math.max(500, Math.floor(timeoutMs / 3)));
      const exactRedirect = certifiedLocalTarget?.kind === "ollama" ? "manual" : undefined;
      const resident = exactRedirect
        ? await isModelResident(ollamaBase, model, probeMs, exactRedirect)
        : await isModelResident(ollamaBase, model, probeMs);
      if (resident === false && liveness) {
        // Loaded first, so the first-token window counts the model's answer
        // and not its load (the load has its own limit, warmModel's).
        logger.info(`build judgment loads ${model} before asking (provider=${provider})`);
        await warmModel(ollamaBase, model, exactRedirect,
          await dispatchNumCtx(ollamaBase, model, localModelSizeBytes(model), probeMs, exactRedirect));
      } else if (resident === false) {
        logger.info(`cold-skip: model not resident (cold or not installed) — background warm attempted (provider=${provider}, model=${model})`);
        // Warm at the same context the real call will request (dispatchNumCtx):
        // a mismatched size would make that call reload the model, and a fixed
        // small size would shrink a chat model that is the classifier fallback.
        // Not awaited: settling that size can take seconds the skip is saving.
        void dispatchNumCtx(ollamaBase, model, localModelSizeBytes(model), probeMs, exactRedirect)
          .then((numCtx) => warmModel(ollamaBase, model, exactRedirect, numCtx));
        return SKIP;
      }
    }
    return callResult((async () => {
      const { dispatch } = await import("../llm-dispatch.js");
      return await dispatch({
        prompt: `${systemPrompt}\n\n---\n\n${userPrompt}`,
        provider: certifiedLocalTarget ? "local" : "ollama",
        ollamaModel: model,
        ...(certifiedLocalTarget
          ? { localTarget: { ...certifiedLocalTarget, apiKey } }
          : localRuntime ? { localRuntime } : {}),
        temperature: 0, maxTokens, timeoutMs, liveness, ...givenUpBy,
        // A classifier wants the answer; a thinking pass spent a review
        // gate's whole budget and returned nothing (muse, 2026-09-17). A
        // judgment too: no local runtime caps reasoning tokens (Ollama's
        // levels are a hint, not a budget), so thinking would spend the
        // answer's num_predict and cut the JSON off.
        think: false,
      });
    })());
  } else if (provider === "xai") {
    // Route through dispatch's callXai (api.x.ai/v1 OpenAI-compat endpoint).
    // Without this, every classifier silently returned null for xAI users
    // — identity / affinity / preference auto-capture all bypassed unless
    // the model itself happened to call remember(). Verified May 2026.
    return callResult((async () => {
      const { dispatch } = await import("../llm-dispatch.js");
      return await dispatch({
        prompt: `${systemPrompt}\n\n---\n\n${userPrompt}`,
        provider: "xai",
        xaiModel: model,
        temperature: 0, maxTokens, timeoutMs,
      });
    })());
  } else if (provider === "gemini" || provider === "ollama-cloud" || provider === "custom") {
    // The OpenAI wire at the address chat uses (llm-dispatch/hosted.ts
    // callOpenAICompatProvider). Until this, a chat on one of them had no
    // summary written, ever: its history was sent whole and then cut.
    return callResult((async () => {
      const { dispatch } = await import("../llm-dispatch.js");
      return await dispatch({
        prompt: `${systemPrompt}\n\n---\n\n${userPrompt}`,
        provider, model,
        temperature: 0, maxTokens, timeoutMs,
      });
    })());
  }
  // A provider nobody has routed: no call.
  return SKIP;
}

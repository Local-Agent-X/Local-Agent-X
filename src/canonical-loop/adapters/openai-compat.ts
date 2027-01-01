/**
 * OpenAI-compatible canonical adapter.
 *
 * Covers every provider whose wire protocol is OpenAI Chat Completions:
 * Ollama (local + Turbo cloud), xAI Grok, OpenAI direct, Together /
 * OpenRouter / any custom OpenAI-shape endpoint. The differences between
 * them are baseURL + apiKey + model name, and that Grok 5 rides xAI's Responses
 * API (providers/xai-models.ts), which also takes its encrypted reasoning back
 * on the next step. So one adapter handles all of them — caller passes the resolved `baseURL` + `apiKey` and we
 * stream, accumulate, finalize. (Gemini does NOT ride this adapter — its
 * compat endpoint empties on tool-laden requests; it uses gemini-native.ts.)
 *
 * Mirrors `codex.ts` shape: convert canonical messages →
 * ChatCompletionMessageParam[], hand off to `OpenAIHttpAdapter` (the
 * same code path used by the legacy `runStandardAgent`), and report
 * stream/tool/done events back through the canonical contract.
 *
 * Stateless: no Codex-style `previousResponseId` chaining. Each turn
 * re-sends full history. provider_state is just `lastTurnIdx`, model,
 * and usage.
 *
 * Empty-response retry: if a turn produces no text, reasoning or tool call,
 * and was not cut off, after sending tools, we retry once without tools so the
 * turn isn't blank (isNoOutputReply). The no-tool latch (markNoToolSupport)
 * only applies to local endpoints — a local model that empties on tools genuinely can't do them
 * (qwen2's silent-fail pattern). A cloud frontier model (Gemini compat, grok,
 * gpt-5) that empties is transient and must NOT be latched, or it narrates
 * every later turn with no tools. See shouldLatchNoToolSupport.
 *
 * Helpers split into ./openai-compat/* — this file is the adapter class.
 */
import type { Adapter, AdapterReport, TurnInput, TurnResult } from "../adapter-contract.js";
import { CONTEXT_WINDOW_EXCEEDED_CODE } from "../adapter-contract.js";
import type { CanonicalMessage, ProviderStateEnvelope } from "../contract-types.js";
import type { ProviderRequest } from "../../providers/adapter/types.js";
import { markNoToolSupport } from "../../providers/types.js";
import { isNoOutputReply, shouldLatchNoToolSupport, shouldRescueTextToolCalls } from "./openai-compat/turn-policy.js";
import { maybeVerifyToolSupport, noteLiveToolCallEvidence } from "../../providers/tool-capability-probe.js";
import { createLogger } from "../../logger.js";

import {
  OPENAI_COMPAT_ADAPTER_NAME,
  OPENAI_COMPAT_ADAPTER_VERSION,
  PROVIDER_STATE_MAX_BYTES,
  type OpenAICompatAdapterOptions,
  type StreamOnceResult,
} from "./openai-compat/types.js";
import { canonicalToChatParam } from "./openai-compat/canonical-to-chat-param.js";
import { thinkLevelInPrompt } from "./openai-compat/local-wire.js";
import { isLocalModelEndpoint } from "../../local-runtimes/model-endpoint.js";
import { getLocalModel, ollamaNativeRootForChatBase } from "../../local-runtimes/cache.js";
import type { LocalModel } from "../../local-runtimes/types.js";
import { DEFAULT_TEMPERATURE } from "../../default-temperature.js";
import { inlineToolLoads, inlinesToolLoads } from "./openai-compat/local-tool-loads.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ContextWindowResolution } from "../../context-manager/model-windows.js";
import type { RequestFit } from "../../context-manager/request-fit.js";
import { applyLocalCap, resolveLocalCap } from "./openai-compat/local-cap.js";
import { continueCutOffReply } from "./openai-compat/cut-off-continuation.js";
import { chatTransportName } from "./openai-compat/chat-transport.js";
import { CHAT_IMAGES, IMAGE_LIMITS, ImageRepair, imageWireForBaseURL } from "./image-repair/index.js";
import { streamOnce, applyToolCallTextFallback, promoteCutOffReasoning } from "./openai-compat/stream-once.js";
import { assessOpenAiCompatPreflight, promptExceedsMeasuredWindow } from "./openai-compat/request-preflight.js";
import { buildTurnTrace } from "./openai-compat/turn-trace.js";
import { resolveStepReasoningEffort, variesEffortPerStep, type ThinkingMode } from "../step-effort.js";
import type { WireReasoningEffort } from "../../providers/reasoning-effort.js";
import { modelAssistantRowShape, modelReplaysReasoning, modelThinking, modelToolStepSampling } from "../../local-runtimes/model-profile.js";
import { usesXaiResponses } from "../../providers/xai-models.js";
import { reasoningPayload, replayableReasoning, type ReasoningPayload } from "./row-reasoning.js";
import { classifyModelStop, userCutOff } from "./model-stop.js";
import { adapterSystemPrompt } from "../turn-loop/well-formed-input.js";

export { OPENAI_COMPAT_ADAPTER_NAME, OPENAI_COMPAT_ADAPTER_VERSION } from "./openai-compat/types.js";
export type { OpenAICompatAdapterOptions, OpenAICompatTarget } from "./openai-compat/types.js";
export { resolveOpenAICompatTarget } from "./openai-compat/resolve-target.js";
export { shouldLatchNoToolSupport, shouldRescueTextToolCalls } from "./openai-compat/turn-policy.js";

const logger = createLogger("canonical-loop.adapters.openai-compat");

/**
 * When should THIS model think? Answered by its declared profile, so the rule
 * travels with the model rather than living in a name regex here. A model with
 * no profile — every cloud model today — returns undefined and keeps the
 * existing behavior exactly, which is what confines this to local runtimes.
 *
 * `step` is recorded for the trace only: a trace that shows the resolved
 * effort without the classification behind it cannot tell a deliberate value
 * from a default one, which cost an hour the first time EXP-6 ran.
 */
function profileThinking(
  model: string | undefined,
  input: TurnInput,
): { mode: ThinkingMode; step: "mechanical" | "standard" } | undefined {
  if (!model) return undefined;
  const thinking = modelThinking(model);
  if (!thinking?.supported) return undefined;
  return {
    mode: thinking.mode,
    step: input.stepEffortHint === "mechanical" ? "mechanical" : "standard",
  };
}

/**
 * The temperature of a model with no profile. A discovered local model gets
 * what its runtime states, or null (the runtime decides), unless the caller
 * asked for something: the app's default is nobody's choice, and sent as if it
 * were it overrode the author's value on every local model.
 */
function turnTemperature(asked: number | undefined, local: LocalModel | null): number | null {
  if (!local || (asked !== undefined && asked !== DEFAULT_TEMPERATURE)) return asked ?? DEFAULT_TEMPERATURE;
  return local.sampling?.temperature ?? null;
}

/** How a turn ended, from its stream: an abort or an error fails it, a
 *  pending tool call keeps it going, anything else ends it cleanly. */
function streamTerminalReason(aborted: boolean, result: StreamOnceResult): "done" | "error" | undefined {
  if (aborted) return "error";
  if (result.interruptedByInject) return "done";
  // Degenerate-stream cut: the guard already surfaced its `stopped` notice
  // and the partial text finalizes in runTurn — the turn ends CLEANLY, never
  // as an error (an error terminal would fail the op and eat the partial). Its
  // stop is DEGENERATE_STOP, on which the turn loop re-drives a turn that
  // made no tool call (turn-loop/cut-off-turn.ts).
  if (result.stoppedByGuard) return "done";
  if (result.firstError) return "error";
  return result.pendingToolCalls.length > 0 ? undefined : "done";
}

export class OpenAICompatAdapter implements Adapter {
  readonly name = OPENAI_COMPAT_ADAPTER_NAME;
  readonly version = OPENAI_COMPAT_ADAPTER_VERSION;

  private aborted = false;
  private aborter: AbortController = new AbortController();
  private inflight: Promise<StreamOnceResult> | null = null;
  /** The tools the last round sent. */
  private lastTools: TurnInput["tools"] | null = null;
  /** Images the provider refused, and what is sent instead (image-repair/),
   *  within the limits of the provider this base URL is. */
  private readonly images: ImageRepair<ChatCompletionMessageParam>;

  constructor(private readonly opts: OpenAICompatAdapterOptions) {
    this.images = new ImageRepair(CHAT_IMAGES, IMAGE_LIMITS[imageWireForBaseURL(opts.baseURL)]);
  }

  private wireMessages(input: TurnInput, model: string | undefined): ChatCompletionMessageParam[] {
    const tools = new Set(input.tools.map(t => t.name));
    const encrypted = model && usesXaiResponses(this.opts.baseURL, model) ? replayableReasoning(input.messages, "xai", model) : undefined;
    return canonicalToChatParam(input.messages, input.pendingRedirect, tools, model ? modelAssistantRowShape(model) : "text-and-tool-calls", model ? modelReplaysReasoning(model) : false, encrypted);
  }

  /** The round's messages and tools. On a local model whose runtime takes a
   *  call to a tool outside `tools`, a tool loaded mid-chat is shown in its
   *  tool_search result instead of the tool list (local-tool-loads.ts). */
  private wireBody(input: TurnInput, model: string | undefined): Pick<ProviderRequest, "messages" | "tools"> {
    const messages = this.wireMessages(input, model);
    const tools = input.tools.map(t => ({
      name: t.name,
      description: t.description ?? "",
      parameters: (t.inputSchema as Record<string, unknown>) ?? {},
    })) as ProviderRequest["tools"];
    const { baseURL } = this.opts;
    const local = baseURL && model ? getLocalModel(baseURL, model) : null;
    if (!inlinesToolLoads(ollamaNativeRootForChatBase(baseURL) !== null, local)) return { messages, tools };
    return inlineToolLoads(messages, tools);
  }

  /** The step's thinking profile and the effort it sends, from the step's
   *  hint as this wire can honor it: none on a local level model, whose level
   *  sits in the cached prompt (local-wire.ts thinkLevelInPrompt), so there
   *  every step keeps the session effort. */
  private stepReasoning(input: TurnInput): { thinking: ReturnType<typeof profileThinking>; reasoningEffort: WireReasoningEffort | undefined } {
    const { baseURL, model } = this.opts;
    // Effort stays the session's on a cloud endpoint (variesEffortPerStep), and
    // on a local model whose thinking level is spelled in the prompt.
    const local = !!baseURL && isLocalModelEndpoint(baseURL);
    const held = !variesEffortPerStep(local ? "local" : "cloud")
      || (!!model && thinkLevelInPrompt(getLocalModel(baseURL!, model)?.thinking));
    const stepEffortHint = held ? undefined : input.stepEffortHint;
    const thinking = profileThinking(model, { ...input, stepEffortHint });
    return { thinking, reasoningEffort: resolveStepReasoningEffort(stepEffortHint, this.opts.reasoningEffort, undefined, thinking) };
  }

  /** The request this turn sends: the round's messages and tools, the model's
   *  sampling, and the tool choice a first turn is held to. */
  private turnRequest(input: TurnInput, reasoningEffort: WireReasoningEffort | undefined): ProviderRequest {
    const { model, baseURL, apiKey } = this.opts;

    // First-turn-only forcing — same posture as the legacy force-tool-use
    // middleware. After the model has called the forced tool once, the
    // pin releases so the agent can narrate / chain.
    const forced = input.turnIdx === 0 ? this.opts.forcedToolChoice : undefined;
    const forcedInList = forced && input.tools.some(t => t.name === forced.name);
    // When no specific tool is pinned, agents still force *some* tool call
    // on turn 0 so weak models can't open with a prose description of one.
    // Turn-0 only; releases afterward. No-op without tools.
    const requireTool =
      input.turnIdx === 0 &&
      !forcedInList &&
      this.opts.requireToolOnFirstTurn === true &&
      input.tools.length > 0;

    // The model card's sampling, from the profile. Omitted fields go unsent,
    // and a runtime default applies — which on Ollama's /v1 is top_p 1.0,
    // not the Modelfile's 0.95, so a profile states it.
    // A discovered local model without a profile runs at its author's sampling,
    // which its runtime states (turnTemperature).
    const profiled = model ? modelToolStepSampling(model) : null;
    const local = baseURL && model ? getLocalModel(baseURL, model) : null;
    const sampling = profiled ?? local?.sampling;
    return {
      apiKey,
      baseURL,
      model,
      systemPrompt: adapterSystemPrompt(this.opts.systemPrompt),
      ...this.wireBody(input, model),
      temperature: profiled?.temperature ?? turnTemperature(this.opts.temperature, local),
      ...(sampling?.topP != null ? { topP: sampling.topP } : {}),
      ...(sampling?.presencePenalty != null ? { presencePenalty: sampling.presencePenalty } : {}),
      ...(sampling?.topK != null ? { topK: sampling.topK } : {}),
      ...(sampling?.minP != null ? { minP: sampling.minP } : {}),
      ...(sampling?.repeatPenalty != null ? { repeatPenalty: sampling.repeatPenalty } : {}),
      maxTokens: this.opts.maxTokens,
      reasoningEffort,
      sessionId: this.opts.sessionId,
      signal: this.aborter.signal,
      ...(forcedInList && forced
        ? { toolChoice: forced }
        : requireTool
          ? { toolChoice: "required" as const }
          : {}),
    };
  }

  /**
   * The request this chat's next message will open with, less the message:
   * `messages` is the conversation it will replay. Sent for one token, it
   * leaves the runtime's cache holding the prompt the message extends
   * (chat-runner/next-opening.ts). Null before the adapter has run a turn:
   * the tool list is the one its last round sent, which is the list the next
   * turn starts with (agent-request/prepare-request/session-tool-memory.ts).
   */
  openingRequest(messages: CanonicalMessage[], signal: AbortSignal): ProviderRequest | null {
    if (!this.lastTools) return null;
    // Not a first round: tool choice is forced there, and it is not part of the prompt.
    const input: TurnInput = { opId: "", turnIdx: 1, messages, tools: this.lastTools };
    return { ...this.turnRequest(input, this.stepReasoning(input).reasoningEffort), maxTokens: 1, signal };
  }

  async runTurn(input: TurnInput, report: (r: AdapterReport) => void): Promise<TurnResult> {
    this.lastTools = input.tools;
    if (this.aborted) {
      report({ kind: "error", code: "aborted", message: "adapter aborted before runTurn", retryable: false });
      return { providerState: this.buildProviderState(input, {}), terminalReason: "error" };
    }

    this.aborter = new AbortController();
    const turnStartedAt = Date.now();
    const { model, baseURL, apiKey } = this.opts;

    const { thinking, reasoningEffort } = this.stepReasoning(input);
    const req = this.turnRequest(input, reasoningEffort);
    if (input.turnIdx === 0) this.opts.onFirstRequest?.(req);

    // Request-fit preflight (see request-preflight.ts). Invariant: a tool
    // loop never sends a step without the tools it started with — if the
    // request doesn't fit the MEASURED window it is too_big and refused with
    // numbers; a floor window is a placeholder and never refuses.
    const preflight = assessOpenAiCompatPreflight({ model, req });
    if (preflight.kind === "refuse") {
      report({ kind: "error", code: CONTEXT_WINDOW_EXCEEDED_CODE, message: preflight.message, retryable: false });
      return {
        providerState: this.buildProviderState(input, { preflight: CONTEXT_WINDOW_EXCEEDED_CODE }),
        terminalReason: "error",
      };
    }

    // Window-aware output cap. vLLM-class engines validate prompt+max_tokens
    // against max_model_len, so on a MEASURED window the reply gets the real
    // completion budget (an explicit cap clamps down to it) — or no cap at
    // all when none is left. See local-cap.ts for the policy.
    applyLocalCap(req, { baseURL, explicitMaxTokens: this.opts.maxTokens, window: preflight.window, fit: preflight.fit });

    const { result, cutOffContinuations } = await this.streamTurn(req, preflight, report, new Set(input.tools.map(t => t.name)));
    const { assembledText, pendingToolCalls, firstError, providerStop, usagePromptTokens, usageCompletionTokens, usageCachedTokens, firstTokenMs } = result;

    // Live tool-capability evidence — AFTER the turn settled, gated on the
    // SAME policy helper as the no-tool latch (shouldLatchNoToolSupport):
    // local endpoints, where behavioral facts about the engine are ours
    // to record. A turn that already produced structured tool calls IS the
    // evidence — record it for free, never spending an HTTP probe on the
    // key. Only evidence-less keys get the background probe: fire-and-forget,
    // at most one per (baseURL, model) per process, and ADVISORY only — the
    // probe never strips tools; only the real failure latches above do.
    // Nothing here is awaited, so no turn ever pays latency for it.
    // Gated on the endpoint alone (no model): the evidence block must keep
    // running for a model that is already verified, since that is the path
    // that lifts a learned latch when a structured tool call comes back.
    if (!this.aborted && !firstError && shouldLatchNoToolSupport(baseURL)) {
      if (pendingToolCalls.length > 0) noteLiveToolCallEvidence(baseURL, model);
      else void maybeVerifyToolSupport(baseURL, model, apiKey);
    }

    let finalizedMessageId: string | null = null;

    // Finalize an assistant CanonicalMessage when there's text OR tool
    // calls. A tool-only turn must still produce an assistant row so
    // the next turn's tool_result can chain to it.
    if (assembledText.length > 0 || pendingToolCalls.length > 0) {
      finalizedMessageId = `cm-${input.opId}-${input.turnIdx}-${Date.now().toString(36)}`;
      const content: { text: string; toolCalls?: typeof pendingToolCalls; reasoning?: string; reasoningPayload?: ReasoningPayload } = { text: assembledText };
      if (pendingToolCalls.length > 0) content.toolCalls = pendingToolCalls;
      // The round's own reasoning, kept on the row so the history rebuild can
      // send it back within the tool loop (model-profile replayReasoning).
      if (model && result.assembledThinking && modelReplaysReasoning(model)) content.reasoning = result.assembledThinking;
      const encrypted = usesXaiResponses(baseURL, model) ? reasoningPayload("xai", model, result.reasoningItems) : undefined;
      if (encrypted) content.reasoningPayload = encrypted;
      const msg: CanonicalMessage = {
        messageId: finalizedMessageId,
        role: "assistant",
        content,
      };
      report({ kind: "message_finalized", message: msg });
    }

    let terminalReason = streamTerminalReason(this.aborted, result);

    // The runtime accepted more prompt tokens than the window it has loaded.
    // On Ollama that means it silently dropped the FRONT of the prompt (the
    // system prompt goes first) and answered from the tail — HTTP 200, no
    // error field, only this counter to tell (measured 2026-09-19).
    const promptOverWindow = promptExceedsMeasuredWindow(usagePromptTokens, preflight.window);
    if (promptOverWindow) {
      logger.warn(`${model}: runtime reports ${usagePromptTokens} prompt tokens against its ${preflight.window.tokens}-token window (${preflight.window.provenance}) — the prompt was truncated at the front`);
    }

    let providerState = this.buildProviderState(input, {
      finalizedMessageId,
      stopReason: providerStop,
      pendingTools: pendingToolCalls.length,
      model,
      ...(usagePromptTokens !== undefined ? { usageInputTokens: usagePromptTokens } : {}),
      ...(usageCompletionTokens !== undefined ? { usageOutputTokens: usageCompletionTokens } : {}),
      // NOT `cacheReadTokens`: that field is Anthropic's cache_read count,
      // which its API reports SEPARATELY from input tokens and the cost
      // ledger prices on top of them. OpenAI-style `cached_tokens` are a
      // slice INSIDE prompt_tokens, so the same field would bill them twice
      // on every cloud provider that reports them. Own field, own meaning.
      ...(usageCachedTokens !== undefined ? { promptCachedTokens: usageCachedTokens } : {}),
      ...(firstTokenMs !== undefined ? { ttftMs: firstTokenMs } : {}),
      ...(promptOverWindow ? { promptOverWindow: true } : {}),
      ...(cutOffContinuations > 0 ? { cutOffContinuations } : {}),
    });

    const sizeCheck = this.checkProviderStateSize(providerState);
    if (sizeCheck) {
      report({ kind: "error", code: "provider_state_oversize", message: sizeCheck, retryable: false });
      providerState = {
        adapterName: OPENAI_COMPAT_ADAPTER_NAME,
        adapterVersion: OPENAI_COMPAT_ADAPTER_VERSION,
        providerPayload: { error: "provider_state_oversize" },
      };
      terminalReason = "error";
    }

    // Real terminal signal — the provider's finish_reason, normalized. See
    // model-stop.ts; decide-outcome trusts it over the shape inference.
    const cutOffByUser = userCutOff(result.interruptedByInject, result.assembledThinking);
    return {
      providerState,
      terminalReason,
      modelStop: classifyModelStop(providerStop, pendingToolCalls.length),
      trace: buildTurnTrace({ req, thinking, result, startedAt: turnStartedAt, promptOverWindow }),
      ...(cutOffByUser ? { cutOffByUser } : {}),
    };
  }

  async abort(reason?: unknown): Promise<void> {
    this.aborted = true;
    try { this.aborter.abort(reason); } catch { /* ignore */ }
    if (this.inflight) { try { await this.inflight; } catch { /* swallow */ } }
  }

  private buildProviderState(input: TurnInput, payload: Record<string, unknown>): ProviderStateEnvelope {
    return {
      adapterName: OPENAI_COMPAT_ADAPTER_NAME,
      adapterVersion: OPENAI_COMPAT_ADAPTER_VERSION,
      providerPayload: { lastTurnIdx: input.turnIdx, ...payload },
    };
  }

  private checkProviderStateSize(env: ProviderStateEnvelope): string | null {
    const size = Buffer.byteLength(JSON.stringify(env), "utf8");
    return size > PROVIDER_STATE_MAX_BYTES
      ? `provider_state size ${size} bytes exceeds cap ${PROVIDER_STATE_MAX_BYTES}`
      : null;
  }

  /** The model's reply for this turn, settled: streamed, continued where the
   *  cap cut it, rescued from text when the call came as prose, and retried
   *  without tools when it came back empty. */
  private async streamTurn(
    req: ProviderRequest,
    preflight: { window: ContextWindowResolution; fit: RequestFit },
    report: (r: AdapterReport) => void,
    callable: Set<string>,
  ): Promise<{ result: StreamOnceResult; cutOffContinuations: number }> {
    const { model, baseURL } = this.opts;
    // On a discovered Ollama runtime a cut-off reply is continued from where
    // it stopped before anything judges it (cut-off-continuation.ts); the
    // reasoning-only promotion waits until the reply is final.
    const continues = await chatTransportName(baseURL) === "ollama-native";
    const run = (r: ProviderRequest) => {
      this.inflight = this.runStreamOnce(r, report, continues);
      return this.inflight;
    };
    let result = await run(req);
    let cutOffContinuations = 0;
    if (continues) {
      const continued = await continueCutOffReply({
        req, result, run, isAborted: () => this.aborted,
        cap: (added) => resolveLocalCap({
          baseURL, explicitMaxTokens: this.opts.maxTokens, window: preflight.window,
          fit: { ...preflight.fit, requestTokens: preflight.fit.requestTokens + added },
        }),
      });
      result = continued.result;
      cutOffContinuations = continued.legs;
      promoteCutOffReasoning(result, report);
    }

    // Tool-call-in-text fallback: some models emit tool calls as raw JSON
    // inside `content` instead of populating tool_calls. Detect + rewrite.
    // Never mine a guard-stopped stream for tool calls — degenerate output
    // must not be able to dispatch anything.
    if (!result.stoppedByGuard && shouldRescueTextToolCalls(baseURL)) {
      applyToolCallTextFallback(result, report, model, callable);
    }

    // Empty-response retry. Some models (qwen2:7b is the canonical offender)
    // accept the `tools` field, run for several seconds, then return nothing
    // at all — a silent failure. Retry once without tools so the turn isn't
    // blank (isNoOutputReply: a reasoning-only or cut-off reply is the turn
    // loop's to re-drive). The PERMANENT no-tool latch only applies to local
    // endpoints, where an empty really does mean the local model can't do
    // tools; a cloud frontier model (xAI, OpenAI) that empties once is
    // transient and must not be latched off for the whole process.
    if (!this.aborted && isNoOutputReply(result) && req.tools.length > 0) {
      const latch = shouldLatchNoToolSupport(baseURL, model);
      logger.info(`${model} returned empty with tools — retrying without tools${latch ? " (latched: local endpoint)" : " (this turn only: cloud endpoint)"}`);
      if (latch) markNoToolSupport(baseURL, model);
      const retryReq: ProviderRequest = { ...req, tools: [] as unknown as ProviderRequest["tools"] };
      this.inflight = this.runStreamOnce(retryReq, report);
      result = await this.inflight;
    }
    this.inflight = null;
    return { result, cutOffContinuations };
  }

  private async runStreamOnce(req: ProviderRequest, report: (r: AdapterReport) => void, keepCutOffReasoning = false): Promise<StreamOnceResult> {
    const result = await streamOnce(req, report, { isAborted: () => this.aborted, sessionId: this.opts.sessionId, keepCutOffReasoning, images: this.images });
    // Mid-stream inject interrupt: streamOnce broke out of the loop and
    // flagged this on the result. The flag flows through to the caller via
    // result.interruptedByInject — runTurn uses it to skip the empty-
    // response retry and pick terminalReason='done' (not 'error') so the
    // worker continues into the next iteration where drainInjectsIntoTurn
    // surfaces the user's text. DO NOT set this.aborted here — that flag
    // is sticky across runTurn calls (see line 64) and would short-circuit
    // the next iteration before the inject could be drained, killing the
    // stream and ignoring the user's message. Observed on xAI Grok: HTTP
    // streaming surfaces events fast enough that this code path fires
    // mid-stream reliably; Anthropic/Codex CLI transports buffer enough
    // that they rarely hit it, which is why the bug only showed up there.
    // The request is aborted: one that has sent nothing yet is not ended by
    // leaving its loop, and would hold a local model busy.
    if (result.interruptedByInject) this.aborter.abort();
    return result;
  }
}

export function createOpenAICompatAdapter(opts: OpenAICompatAdapterOptions): OpenAICompatAdapter {
  return new OpenAICompatAdapter(opts);
}

/**
 * Gemini native adapter — canonical adapter contract over Google's
 * generateContent API. Structurally mirrors codex.ts / anthropic.ts: convert
 * canonical messages → the shared TransportMessage envelope, hand to the
 * Gemini transport, and report stream/tool/done events back through the
 * contract.
 *
 * Replaces the OpenAI-compat path for Gemini, whose compat shim returns empty
 * STOP completions nondeterministically on tool-laden requests (an unfixable
 * Google bug). Stateless like openai-compat — no Codex-style response-id
 * chaining; each turn re-sends full history.
 */
import type { Adapter, AdapterReport, TurnInput, TurnResult } from "../adapter-contract.js";
import type { CanonicalMessage, ProviderStateEnvelope } from "../contract-types.js";
import type { GeminiNativeTransport, GeminiNativeRequest } from "./gemini-native-transport.js";
import { canonicalToTransport } from "./canonical-to-transport.js";
import { hasInjects } from "../../agent-loop/inject-queue.js";
import { classifyModelStop, refusalError, userCutOff } from "./model-stop.js";
import { buildHostedTurnTrace } from "./hosted-turn-trace.js";
import { finalizeAssistantRow } from "./finalize-assistant.js";
import { reasoningPayload, replayableReasoning } from "./row-reasoning.js";
import type { GeminiCallSignatures, GeminiUsage } from "./gemini-native-transport.js";
import { parseArgs } from "./tool-call-text-repair.js";
import { forwardRetryNotice, withTransportRetry } from "./transport-retry.js";
import { wakeOnSendNow } from "./wake-on-send-now.js";
import { IMAGE_LIMITS, ImageRepair, TRANSPORT_IMAGES } from "./image-repair/index.js";
import { carriedErrorFields } from "../../provider-error.js";
import { adapterSystemPrompt } from "../turn-loop/well-formed-input.js";

export const GEMINI_NATIVE_ADAPTER_NAME = "gemini-native";
export const GEMINI_NATIVE_ADAPTER_VERSION = "1.0.0";
const PROVIDER_STATE_MAX_BYTES = 256 * 1024;

export interface GeminiNativeAdapterOptions {
  transport?: GeminiNativeTransport;
  model: string;
  apiKey: string;
  systemPrompt?: string;
  temperature?: number;
  /** Gemini 2.5/3.x are reasoning models — request thinking when capable. */
  thinking?: boolean;
  sessionId?: string;
  forcedToolChoice?: { type: "tool"; name: string };
}

export class GeminiNativeAdapter implements Adapter {
  readonly name = GEMINI_NATIVE_ADAPTER_NAME;
  readonly version = GEMINI_NATIVE_ADAPTER_VERSION;

  private aborted = false;
  private aborter: AbortController = new AbortController();
  private inflight: Promise<void> | null = null;
  private readonly transportPromise: Promise<GeminiNativeTransport>;
  /** Images the provider refused, and what is sent instead (image-repair/). */
  private readonly images = new ImageRepair(TRANSPORT_IMAGES, IMAGE_LIMITS.gemini);

  constructor(private readonly opts: GeminiNativeAdapterOptions) {
    this.transportPromise = opts.transport
      ? Promise.resolve(opts.transport)
      : import("./gemini-native-transport.js").then(m => m.defaultGeminiNativeTransport());
  }

  async runTurn(input: TurnInput, report: (r: AdapterReport) => void): Promise<TurnResult> {
    if (this.aborted) {
      report({ kind: "error", code: "aborted", message: "adapter aborted before runTurn", retryable: false });
      return { providerState: this.buildProviderState(input, {}), terminalReason: "error" };
    }

    this.aborter = new AbortController();
    const transport = await this.transportPromise;
    const forcedToolChoice = input.turnIdx === 0 ? this.opts.forcedToolChoice : undefined;

    let assembledText = "";
    let assembledThinking = "";
    let firstEventAt: number | undefined;
    const toolCallIds: string[] = [];
    const pendingToolCalls: Array<{ id: string; name: string; arguments: string }> = [];
    let firstError: { code: string; message: string } | null = null;
    let providerStop: string | undefined;
    let usageInputTokens: number | undefined;
    let usageOutputTokens: number | undefined;
    let usageCachedTokens: number | undefined;
    let interruptedByInject = false;
    let signatures: GeminiCallSignatures | undefined;

    const req: GeminiNativeRequest = {
      model: this.opts.model,
      apiKey: this.opts.apiKey,
      systemPrompt: adapterSystemPrompt(this.opts.systemPrompt),
      messages: canonicalToTransport(input.messages, input.pendingRedirect, new Set(input.tools.map(t => t.name)), undefined,
        replayableReasoning(input.messages, "gemini", this.opts.model)),
      tools: input.tools.map(t => ({ name: t.name, description: t.description ?? "", parameters: (t.inputSchema as Record<string, unknown>) ?? {} })),
      signal: this.aborter.signal,
      temperature: this.opts.temperature,
      thinking: this.opts.thinking,
      forcedToolChoice,
    };

    const consume = async (): Promise<void> => {
      const send = this.images.open(req);
      try {
        for await (const ev of wakeOnSendNow(withTransportRetry(() => transport.stream(send.current()), {
          label: "gemini",
          signal: req.signal,
          isAborted: () => this.aborted,
          repair: send.repair,
        }), this.opts.sessionId)) {
          if (this.aborted) break;
          if (this.opts.sessionId && hasInjects(this.opts.sessionId)) {
            interruptedByInject = true;
            try { this.aborter?.abort(); } catch { /* already aborted */ }
            break;
          }
          if (ev.type === "send_now") continue;
          if (forwardRetryNotice(ev, report)) continue;
          if ((ev.type === "text" || ev.type === "thinking" || ev.type === "tool_call") && firstEventAt === undefined) firstEventAt = Date.now();
          if (ev.type === "tool_observed") {
            report({ kind: "tool_observed", tool: ev.name, ...(ev.arguments ? { arguments: ev.arguments } : {}) });
            continue;
          }
          if (ev.type === "thinking") {
            if (ev.delta) { assembledThinking += ev.delta; report({ kind: "reasoning_chunk", delta: ev.delta }); }
            continue;
          }
          if (ev.type === "text") {
            if (ev.delta.length === 0) continue;
            assembledText += ev.delta;
            report({ kind: "stream_chunk", body: { delta: ev.delta } });
            continue;
          }
          if (ev.type === "tool_call") {
            toolCallIds.push(ev.id);
            pendingToolCalls.push({ id: ev.id, name: ev.name, arguments: ev.arguments });
            report({ kind: "tool_call_requested", call: { toolCallId: ev.id, tool: ev.name, args: parseArgs(ev.arguments) } });
            continue;
          }
          if (ev.type === "error") {
            if (!firstError) firstError = { code: ev.code, message: ev.message };
            report({ kind: "error", code: ev.code, message: ev.message, retryable: ev.retryable === true, ...carriedErrorFields(ev) });
            continue;
          }
          if (ev.type === "done") {
            providerStop = ev.stopReason;
            const { usage, thoughtSignatures } = ev as { usage?: GeminiUsage; thoughtSignatures?: GeminiCallSignatures };
            signatures = thoughtSignatures;
            if (usage) {
              usageInputTokens = usage.inputTokens;
              usageOutputTokens = usage.outputTokens;
              usageCachedTokens = usage.cachedTokens;
            }
            // A SAFETY / blocked stop carries no text; without this the turn
            // ended "done" and the user saw silence (model-stop.ts).
            const refusal = refusalError(ev.stopReason);
            if (refusal) {
              if (!firstError) firstError = refusal;
              report({ kind: "error", ...refusal, retryable: false });
            }
            continue;
          }
        }
      } catch (e) {
        const message = (e as Error).message ?? String(e);
        if (!firstError) firstError = { code: "transport_exception", message };
        report({ kind: "error", code: "transport_exception", message, retryable: false });
      }
    };

    const startedAt = Date.now();
    this.inflight = consume();
    try { await this.inflight; } finally { this.inflight = null; }

    const finalizedMessageId = finalizeAssistantRow("cm", input, {
      text: assembledText,
      toolCalls: pendingToolCalls,
      reasoningPayload: signatures && Object.keys(signatures).length > 0 ? reasoningPayload("gemini", req.model, signatures) : undefined,
    }, report);

    let terminalReason: "done" | "error" | undefined;
    if (this.aborted) terminalReason = "error";
    else if (interruptedByInject) terminalReason = "done";
    else if (firstError) terminalReason = "error";
    else if (toolCallIds.length > 0) terminalReason = undefined;
    else terminalReason = "done";

    const providerState = this.buildProviderState(input, {
      finalizedMessageId,
      stopReason: providerStop,
      pendingTools: toolCallIds.length,
      model: this.opts.model,
      ...(usageInputTokens !== undefined ? { usageInputTokens } : {}),
      ...(usageOutputTokens !== undefined ? { usageOutputTokens } : {}),
      // Inside usageInputTokens, as codex.ts and openai-compat.ts record theirs;
      // cost-recording.ts prices it at the cache rate.
      ...(usageCachedTokens !== undefined ? { promptCachedTokens: usageCachedTokens } : {}),
    });

    // req carries the API key; the trace copies its fields by name and never it.
    const trace = buildHostedTurnTrace({
      model: req.model,
      systemPrompt: req.systemPrompt,
      messages: req.messages,
      tools: req.tools,
      temperature: req.temperature,
      toolChoice: req.forcedToolChoice,
      options: { thinking: req.thinking },
    }, {
      text: assembledText,
      thinking: assembledThinking,
      toolCalls: pendingToolCalls,
      stopReason: providerStop,
      promptTokens: usageInputTokens,
      completionTokens: usageOutputTokens,
      cachedTokens: usageCachedTokens,
      firstTokenMs: firstEventAt === undefined ? undefined : firstEventAt - startedAt,
      error: firstError,
    }, startedAt);

    // Real terminal signal — Gemini's finishReason, normalized. See
    // model-stop.ts; decide-outcome trusts it over the shape inference.
    const cutOffByUser = userCutOff(interruptedByInject, assembledThinking);
    return { providerState, terminalReason, modelStop: classifyModelStop(providerStop, toolCallIds.length), trace, ...(cutOffByUser ? { cutOffByUser } : {}) };
  }

  async abort(reason?: unknown): Promise<void> {
    this.aborted = true;
    try { this.aborter.abort(reason); } catch { /* ignore */ }
    if (this.inflight) { try { await this.inflight; } catch { /* swallow */ } }
  }

  private buildProviderState(input: TurnInput, payload: Record<string, unknown>): ProviderStateEnvelope {
    const env: ProviderStateEnvelope = {
      adapterName: GEMINI_NATIVE_ADAPTER_NAME,
      adapterVersion: GEMINI_NATIVE_ADAPTER_VERSION,
      providerPayload: { lastTurnIdx: input.turnIdx, ...payload },
    };
    if (JSON.stringify(env).length > PROVIDER_STATE_MAX_BYTES) {
      return { adapterName: GEMINI_NATIVE_ADAPTER_NAME, adapterVersion: GEMINI_NATIVE_ADAPTER_VERSION, providerPayload: { error: "provider_state_oversize" } };
    }
    return env;
  }
}

export function createGeminiNativeAdapter(opts: GeminiNativeAdapterOptions): GeminiNativeAdapter {
  return new GeminiNativeAdapter(opts);
}

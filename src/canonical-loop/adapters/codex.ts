/**
 * Codex adapter — v1.1 implementation of the canonical adapter contract.
 * Structurally mirrors anthropic.ts; the transport calls the Codex
 * Responses API instead of the Anthropic CLI proxy.
 *
 * `previousResponseId` chaining: Codex threads encrypted reasoning
 * across turns via this ID. We store it in `provider_state` at the end
 * of each turn and read it back at the start of the next, passing it to
 * the transport so the model can reconstruct its reasoning context
 * without resending it as plaintext.
 */
import type { Adapter, AdapterReport, TurnInput, TurnResult } from "../adapter-contract.js";
import type { ProviderStateEnvelope } from "../contract-types.js";
import type { CodexTransport } from "./codex-transport.js";
import { clampNoneForCloud, DEFAULT_REASONING_EFFORT, type ReasoningEffort } from "../../providers/reasoning-effort.js";
import type { AnthropicTransportRequest } from "./anthropic.js";
import { canonicalToTransport } from "./canonical-to-transport.js";
import { hasInjects } from "../../agent-loop/inject-queue.js";
import { classifyModelStop, refusalError, userCutOff } from "./model-stop.js";
import { buildHostedTurnTrace, type HostedTurnOutcome } from "./hosted-turn-trace.js";
import { finalizeAssistantRow } from "./finalize-assistant.js";
import { reasoningPayload, replayableReasoning } from "./row-reasoning.js";
import { parseArgs } from "./tool-call-text-repair.js";
import { forwardRetryNotice, withTransportRetry } from "./transport-retry.js";
import { wakeOnSendNow } from "./wake-on-send-now.js";
import { IMAGE_LIMITS, ImageRepair, TRANSPORT_IMAGES } from "./image-repair/index.js";
import { carriedErrorFields, type ProviderErrorFields } from "../../provider-error.js";
import { resolveStepReasoningEffort, variesEffortPerStep } from "../step-effort.js";
import { PROVIDERS } from "../../providers/registry.js";

export const CODEX_ADAPTER_NAME = "codex";
export const CODEX_ADAPTER_VERSION = "1.0.0";
export const CODEX_PROVIDER_STATE_MAX_BYTES = 256 * 1024;

export interface CodexAdapterOptions {
  transport?: CodexTransport;
  model?: string;
  systemPrompt?: string;
  maxTokens?: number;
  /** User-selected thinking depth — sent as `reasoning.effort` on the
   *  Responses API. Absent = medium (see codex-client/request.ts). */
  reasoningEffort?: ReasoningEffort;
  providerStateMaxBytes?: number;
  sessionId?: string;
  /**
   * Forced single-tool selection from the intent classifier. Applied on
   * turn 0 only — releases on later turns so the model can chain.
   */
  forcedToolChoice?: { type: "tool"; name: string };
}

export class CodexAdapter implements Adapter {
  readonly name = CODEX_ADAPTER_NAME;
  readonly version = CODEX_ADAPTER_VERSION;

  private aborted = false;
  private aborter: AbortController = new AbortController();
  private inflight: Promise<void> | null = null;
  private readonly transportPromise: Promise<CodexTransport>;
  /** Images the provider refused, and what is sent instead (image-repair/):
   *  the Responses API takes OpenAI's image limits. */
  private readonly images = new ImageRepair(TRANSPORT_IMAGES, IMAGE_LIMITS.openai);

  constructor(private readonly opts: CodexAdapterOptions = {}) {
    this.transportPromise = opts.transport
      ? Promise.resolve(opts.transport)
      : import("./codex-transport.js").then(m => m.defaultCodexTransport());
  }

  async runTurn(input: TurnInput, report: (r: AdapterReport) => void): Promise<TurnResult> {
    if (this.aborted) {
      report({ kind: "error", code: "aborted", message: "adapter aborted before runTurn", retryable: false });
      return { providerState: this.buildProviderState(input, {}, undefined), terminalReason: "error" };
    }

    this.aborter = new AbortController();
    const transport = await this.transportPromise;

    // Read previousResponseId stored from the prior turn.
    const prevResponseId = (input.providerState?.providerPayload as Record<string, unknown> | undefined)
      ?.previousResponseId as string | undefined;

    let assembledText = "";
    let assembledThinking = "";
    let firstEventAt: number | undefined;
    let finalizedMessageId: string | null = null;
    const toolCallIds: string[] = [];
    // Track full tool_call info (not just IDs) so we can finalize an
    // assistant message that includes them — required for the next turn's
    // function_call_output to chain correctly through the API.
    const pendingToolCalls: Array<{ id: string; name: string; arguments: string }> = [];
    let firstError: { code: string; message: string } | null = null;
    let providerStop: string | undefined;
    let newResponseId: string | undefined;
    let reasoningItems: unknown[] | undefined;
    let usageInputTokens: number | undefined;
    let usageOutputTokens: number | undefined;
    let usageCachedTokens: number | undefined;
    // Set when the streaming loop breaks because hasInjects() fired. Distinct
    // from this.aborted (cancel/error path) — terminalReason resolves to
    // "done" so the worker continues to the next iteration where
    // drainInjectsIntoTurn surfaces the inject. See openai-compat.ts /
    // anthropic.ts for the matching fix.
    let interruptedByInject = false;

    const forcedToolChoice = input.turnIdx === 0 ? this.opts.forcedToolChoice : undefined;

    const model = this.opts.model ?? PROVIDERS.codex.defaultModel;
    const req: AnthropicTransportRequest & { previousResponseId?: string; reasoningEffort?: ReasoningEffort } = {
      model,
      systemPrompt: adapterSystemPrompt(this.opts.systemPrompt),
      messages: canonicalToTransport(input.messages, input.pendingRedirect, new Set(input.tools.map(t => t.name)), undefined,
        replayableReasoning(input.messages, "codex", model)),
      tools: convertTools(input.tools),
      signal: this.aborter.signal,
      maxTokens: this.opts.maxTokens,
      sessionId: this.opts.sessionId,
      previousResponseId: prevResponseId,
      // A cloud endpoint keeps the session's effort on every step: an effort
      // that changes between requests costs the prompt cache
      // (variesEffortPerStep in step-effort.ts). The "medium" ceiling below
      // applies only if that ever allows Codex a mechanical step — this
      // endpoint measured ~40% EMPTY responses at "low"
      // (codex-client/request.ts:72-73).
      // clampNoneForCloud: this adapter passes no thinking profile, so the
      // resolver cannot return "none" today — but the Responses API has no
      // such value, and a type-level guarantee beats a reading of the call.
      reasoningEffort: clampNoneForCloud(
        resolveStepReasoningEffort(variesEffortPerStep("cloud") ? input.stepEffortHint : undefined, this.opts.reasoningEffort, "medium") ?? DEFAULT_REASONING_EFFORT,
      ),
      forcedToolChoice,
    };

    // Idle-event detection lives in turn-loop now (provider-agnostic).

    const consume = async (): Promise<void> => {
      const send = this.images.open(req);
      try {
        for await (const ev of wakeOnSendNow(withTransportRetry(
          () => transport.stream(send.current() as Parameters<typeof transport.stream>[0]),
          { label: "codex", signal: req.signal, isAborted: () => this.aborted, repair: send.repair },
        ), this.opts.sessionId)) {
          if (this.aborted) break;
          // Mid-stream user interrupt — same shape as anthropic.ts. When
          // the user types during a long in-stream tool-loop, abort the
          // stream so the next driveTurn drains the inject and the model
          // sees the user's message on its next API call.
          if (this.opts.sessionId && hasInjects(this.opts.sessionId)) {
            // DO NOT set this.aborted — sticky across runTurn calls, would
            // short-circuit the next iteration before the inject lands.
            interruptedByInject = true;
            try { this.aborter?.abort(); } catch { /* already aborted */ }
            break;
          }
          if (ev.type === "send_now") continue;
          if (forwardRetryNotice(ev, report)) continue;
          if ((ev.type === "text" || ev.type === "thinking" || ev.type === "tool_call") && firstEventAt === undefined) firstEventAt = Date.now();
          if (ev.type === "text") {
            if ((ev as { delta?: string }).delta?.length === 0) continue;
            assembledText += (ev as { delta: string }).delta;
            report({ kind: "stream_chunk", body: { delta: (ev as { delta: string }).delta } });
            continue;
          }
          if (ev.type === "thinking") {
            const d = (ev as { delta?: string }).delta;
            if (d) { assembledThinking += d; report({ kind: "reasoning_chunk", delta: d }); }
            continue;
          }
          if (ev.type === "tool_observed") {
            const observed = ev as { name: string; arguments?: string };
            report({ kind: "tool_observed", tool: observed.name, ...(observed.arguments ? { arguments: observed.arguments } : {}) });
            continue;
          }
          if (ev.type === "tool_input") {
            report({ kind: "heartbeat", writing: (ev as { name: string }).name });
            continue;
          }
          if (ev.type === "tool_call") {
            const tc = ev as { id: string; name: string; arguments: string };
            toolCallIds.push(tc.id);
            pendingToolCalls.push({ id: tc.id, name: tc.name, arguments: tc.arguments });
            report({ kind: "tool_call_requested", call: { toolCallId: tc.id, tool: tc.name, args: parseArgs(tc.arguments) } });
            continue;
          }
          if (ev.type === "error") {
            const err = ev as { code: string; message: string; retryable?: boolean } & ProviderErrorFields;
            if (!firstError) firstError = { code: err.code, message: err.message };
            report({ kind: "error", code: err.code, message: err.message, retryable: err.retryable === true, ...carriedErrorFields(err) });
            continue;
          }
          if (ev.type === "done") {
            providerStop = (ev as { stopReason?: string }).stopReason;
            newResponseId = (ev as { responseId?: string }).responseId;
            reasoningItems = (ev as { reasoningItems?: unknown[] }).reasoningItems;
            const usage = (ev as { usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number } }).usage;
            if (usage) {
              usageInputTokens = usage.inputTokens;
              usageOutputTokens = usage.outputTokens;
              usageCachedTokens = usage.cachedTokens;
            }
            // A reply the API ended for content policy ("content_filter")
            // carries no text; without this the turn ended "done" and the
            // user saw silence (model-stop.ts).
            const refusal = refusalError(providerStop);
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

    // An empty or cut-off turn is reported as it came back; the turn loop
    // re-drives it. A reply cut off at the output limit carries
    // "max_output_tokens" (cut-off-turn.ts); a stream that closed with no
    // response was already re-sent by the transport retry (transport-retry.ts
    // invariant 7), still carries STREAM_CLOSED_STOP, and the empty-turn
    // terminal says to send again, then to reconnect (empty-turn-termination.ts).

    finalizedMessageId = finalizeAssistantRow("cm", input, {
      text: assembledText,
      toolCalls: pendingToolCalls,
      reasoningPayload: reasoningPayload("codex", req.model, reasoningItems),
    }, report);

    let terminalReason: "done" | "error" | undefined;
    if (this.aborted) {
      terminalReason = "error";
    } else if (interruptedByInject) {
      // Stream cut short by mid-turn user inject. terminalReason='done' so
      // the worker sees hasInjects=true and continues to the next iteration
      // where drainInjectsIntoTurn surfaces the inject text.
      terminalReason = "done";
    } else if (firstError) {
      terminalReason = "error";
    } else if (toolCallIds.length > 0) {
      terminalReason = undefined;
    } else {
      terminalReason = "done";
    }

    let providerState = this.buildProviderState(input, {
      finalizedMessageId,
      stopReason: providerStop,
      pendingTools: toolCallIds.length,
      // model is surfaced for soak-metrics' cost lookup (getPricing).
      model: this.opts.model ?? PROVIDERS.codex.defaultModel,
      // Codex CLI surfaces usage as a separate event before `done`;
      // the transport buffers + attaches it. Skip when absent so we
      // don't pollute soak with spurious zeros.
      ...(usageInputTokens !== undefined ? { usageInputTokens } : {}),
      ...(usageOutputTokens !== undefined ? { usageOutputTokens } : {}),
      // Inside usageInputTokens, as openai-compat records Grok's and GPT's;
      // op-usage.ts and cost-recording.ts read it under this one name.
      ...(usageCachedTokens !== undefined ? { promptCachedTokens: usageCachedTokens } : {}),
    }, newResponseId);

    const sizeCheck = this.checkProviderStateSize(providerState);
    if (sizeCheck) {
      report({ kind: "error", code: "provider_state_oversize", message: sizeCheck, retryable: false });
      providerState = {
        adapterName: CODEX_ADAPTER_NAME,
        adapterVersion: CODEX_ADAPTER_VERSION,
        providerPayload: { error: "provider_state_oversize" },
      };
      terminalReason = "error";
    }

    const trace = codexTrace(req, {
      text: assembledText,
      thinking: assembledThinking,
      toolCalls: pendingToolCalls,
      stopReason: providerStop,
      promptTokens: usageInputTokens,
      completionTokens: usageOutputTokens,
      firstTokenMs: firstEventAt === undefined ? undefined : firstEventAt - startedAt,
      error: firstError,
    }, startedAt);

    // Real terminal signal — the model's stop_reason, normalized. See
    // model-stop.ts; decide-outcome trusts it over the shape inference.
    const cutOffByUser = userCutOff(interruptedByInject, assembledThinking);
    return { providerState, terminalReason, modelStop: classifyModelStop(providerStop, toolCallIds.length), trace, ...(cutOffByUser ? { cutOffByUser } : {}) };
  }

  async abort(reason?: unknown): Promise<void> {
    this.aborted = true;
    try { this.aborter.abort(reason); } catch { /* ignore */ }
    if (this.inflight) { try { await this.inflight; } catch { /* swallow */ } }
  }

  private buildProviderState(
    input: TurnInput,
    payload: Record<string, unknown>,
    responseId: string | undefined,
  ): ProviderStateEnvelope {
    return {
      adapterName: CODEX_ADAPTER_NAME,
      adapterVersion: CODEX_ADAPTER_VERSION,
      providerPayload: {
        lastTurnIdx: input.turnIdx,
        ...(responseId ? { previousResponseId: responseId } : {}),
        ...payload,
      },
    };
  }

  private checkProviderStateSize(env: ProviderStateEnvelope): string | null {
    const max = this.opts.providerStateMaxBytes ?? CODEX_PROVIDER_STATE_MAX_BYTES;
    const size = Buffer.byteLength(JSON.stringify(env), "utf8");
    return size > max ? `provider_state size ${size} bytes exceeds cap ${max}` : null;
  }
}

// ── helpers ──────────────────────────────────────────────────────────────
// CanonicalMessage[] → TransportMessage[] conversion lives in the shared
// canonicalToTransport helper. Adapters are expected to import it instead
// of rolling their own — see canonical-to-transport.ts for the contract.

import type { TransportTool } from "./anthropic.js";
import { adapterSystemPrompt } from "../turn-loop/well-formed-input.js";

function convertTools(tools: TurnInput["tools"]): TransportTool[] {
  return tools.map(t => ({ name: t.name, description: t.description ?? "", parameters: ((t.inputSchema as Record<string, unknown>) ?? {}) }));
}

/** The turn's trace: the request as handed to the transport, and the answer. */
function codexTrace(
  req: AnthropicTransportRequest & { previousResponseId?: string; reasoningEffort?: ReasoningEffort },
  outcome: HostedTurnOutcome,
  startedAt: number,
) {
  return buildHostedTurnTrace({
    model: req.model,
    systemPrompt: req.systemPrompt,
    messages: req.messages,
    tools: req.tools,
    maxTokens: req.maxTokens,
    reasoningEffort: req.reasoningEffort,
    toolChoice: req.forcedToolChoice,
    options: { previousResponseId: req.previousResponseId },
  }, outcome, startedAt);
}

export function createCodexAdapter(opts: CodexAdapterOptions = {}): CodexAdapter {
  return new CodexAdapter(opts);
}

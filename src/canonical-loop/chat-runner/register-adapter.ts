// Provider → adapter dispatch. Picks the right canonical adapter based on
// prepared.provider and registers it for the op. Every branch sends the
// prompt's session-stable sections as the system text (stableSystemText
// below); the per-message ones are a row of the conversation. The branches:
//   - anthropic / anthropic-api → AnthropicAdapter (native Messages API)
//   - codex       → CodexAdapter
//   - everything else → OpenAICompatAdapter (one wire shape, swapped
//     baseURL+apiKey per provider). For "local" we additionally check the
//     per-model cloud-Ollama set, so picking a Turbo model from inside
//     the local dropdown still routes to the cloud endpoint.

import type { PreparedAgentRequest } from "../../agent-request/types.js";
import { stableSystemPrefixLength } from "../../agent-request/prepare-request/build-system-prompt.js";
import { registerAdapterForOp } from "../runtime.js";
import { createAnthropicAdapter } from "../adapters/anthropic.js";
import { defaultAnthropicTransport } from "../adapters/anthropic-transport.js";
import type { OpenAICompatTarget } from "../adapters/openai-compat.js";
import { isAnthropicProvider } from "../../providers/provider-ids.js";
import { isReasoningModel } from "../../providers/registry.js";
import { effortForAnthropic } from "../../providers/reasoning-effort.js";
import { anthropicEffortLevels } from "../../anthropic-models.js";
import { localPromptSplit } from "./local-prompt-split.js";
import { checkOpeningReadAhead, keepOpeningBuilder, readsOpeningAhead } from "./opening-read.js";

export async function registerAdapterForChat(
  opId: string,
  prepared: PreparedAgentRequest,
  sessionId: string,
  resolvedTarget?: OpenAICompatTarget | null,
): Promise<void> {
  const forcedToolChoice = prepared.toolChoice;

  if (isAnthropicProvider(prepared.provider)) {
    // The subscription entry lets the transport resolve the sign-in itself
    // (direct-HTTP OAuth first, the CLI proxy as fallback). The API-key entry
    // pins the credential the turn was admitted with: its transport must
    // carry THAT key — never a subscription token the box also happens to
    // hold — so what the user picked is what runs and what is billed.
    const transport = prepared.provider === "anthropic-api" && prepared.authSource
      ? defaultAnthropicTransport({ credential: prepared.apiKey, source: prepared.authSource })
      : undefined;
    registerAdapterForOp(opId, () => {
      // The system text is the prompt's session-stable sections only; what is
      // rebuilt per message (recalled memory, the clock, the day's log,
      // notices) is a row of the conversation, seeded after the user's message
      // (local-prompt-split.ts). In the system text those sections sat IN
      // FRONT of the conversation, so each new message found none of it in
      // cache: ~24k tokens read and 98-266k written at every message of a
      // night's chat (2026-12-24).
      const split = localPromptSplit(prepared, sessionId);
      return createAnthropicAdapter({
        systemPrompt: split ? split.head : prepared.systemPrompt,
        model: prepared.model,
        sessionId,
        forcedToolChoice,
        transport,
        // The session's think level, as this model's effort (the same setting
        // Codex and the OpenAI-compatible providers already receive). Fixed for
        // the op: a per-step change to top-level effort would invalidate the
        // conversation cache, so the step-effort hint is not applied here.
        effort: effortForAnthropic(prepared.reasoningEffort, anthropicEffortLevels(prepared.model)),
        // Chat streams real "Thinking" via the direct-HTTP OAuth path when a
        // subscription token is resolvable; auto-falls back to the CLI proxy
        // otherwise. Sub-agents/builds omit this and stay on the CLI loop.
        preferDirectHttp: true,
        // A person types into this chat, and may come back after the cache
        // would have expired: it is kept warm meanwhile (cache-keep-alive.ts).
        keepCacheWarm: true,
        // Split the system text into [never changes | changes rarely] blocks
        // instead of shipping one. Computed HERE, inside the lazy factory, so
        // it reflects the final prompt: prepare-request and create-op append
        // sections, and the capability-aware degradation pass can drop some —
        // all of which land before the adapter is actually constructed.
        //
        // The first block is core-identity/* + runtime-context + app-manifest
        // + agent-rules + provider-hint (stableSystemPrefixLength). The
        // manifest is snapshotted per session; AGENTS.md is re-read and only
        // changes when the rules are edited (one miss per edit). It and the
        // tools carry a 1-hour breakpoint (cache-breakpoints.ts
        // hasStableSystemSplit). The second holds what can change within a
        // chat (the tool guidance when the tool set grows, a folded summary)
        // and is covered by the conversation breakpoint below.
        systemStablePrefixLen: stableSystemPrefixLength(split ? split.headSections : prepared.renderedPromptSections),
        // Cache the conversation prefix, not just system+tools.
        //
        // Without this the breakpoint sits at the end of the system blocks and
        // never advances, so every turn re-sends the whole growing message tail
        // as uncached input at full rate. Measured on a real 160-turn chat op:
        // cacheRead pinned at 88,104 for all 160 turns, cacheCreate zero after
        // turn 0, and 3.5M tokens of tail re-sent at 10x the cache-read price.
        //
        // Safe here because everything in front of the breakpoint is the
        // same bytes from one request to the next, within a message's tool
        // loop and across messages: the system text holds no per-message
        // section (the split above). A breakpoint under a prefix that changes
        // is the failure mode to avoid: it writes every turn and never reads.
        //
        // Compaction is the regime this has to survive, and it only does
        // because the summary is PINNED per op (turn-loop/compact-summary-
        // cache.ts): the view is never persisted, so without the pin each
        // turn would put different bytes at message index 0 and this
        // breakpoint would never read back a thing. With it, index 0 is
        // byte-identical until the summarized view fills again — then one
        // miss and one re-write, which IS the normal price of compaction. If
        // that pin is ever removed, this flag stops paying on long chats.
        cacheConversation: true,
      });
    });
    return;
  }

  if (prepared.provider === "codex") {
    const { createCodexAdapter } = await import("../adapters/codex.js");
    // The instructions are the prompt's session-stable sections, as on every
    // provider (local-prompt-split.ts): Codex caches by prompt prefix too.
    registerAdapterForOp(opId, () =>
      createCodexAdapter({
        systemPrompt: stableSystemText(prepared, sessionId),
        model: prepared.model,
        reasoningEffort: prepared.reasoningEffort,
        sessionId,
        forcedToolChoice,
      }),
    );
    return;
  }

  // Gemini uses its NATIVE generateContent API, not the OpenAI-compat shim:
  // the compat endpoint returns empty STOP completions nondeterministically on
  // tool-laden requests (an unfixable Google bug). resolveOpenAICompatTarget
  // still resolves the key/base; the native adapter takes the key.
  if (prepared.provider === "gemini") {
    const { resolveOpenAICompatTarget } = await import("../adapters/openai-compat.js");
    const target = await resolveOpenAICompatTarget("gemini", prepared);
    if (!target) {
      throw new Error("gemini has no usable target — check API key config");
    }
    const { createGeminiNativeAdapter } = await import("../adapters/gemini-native.js");
    registerAdapterForOp(opId, () =>
      createGeminiNativeAdapter({
        model: prepared.model,
        apiKey: target.apiKey,
        // Gemini's implicit cache keys on the prompt prefix, the system
        // instruction first (local-prompt-split.ts).
        systemPrompt: stableSystemText(prepared, sessionId),
        temperature: prepared.temperature,
        thinking: isReasoningModel("gemini", prepared.model),
        sessionId,
        forcedToolChoice,
      }),
    );
    return;
  }

  // OpenAI-compat providers: local, ollama-cloud, xai, openai, custom.
  // One adapter, one wire shape — only the baseURL + apiKey swap per provider.
  const { createOpenAICompatAdapter } = await import("../adapters/openai-compat.js");
  const { localModelEvidenceForResolvedTarget, resolveOpenAICompatTarget } =
    await import("../adapters/openai-compat/resolve-target.js");
  // Local per-model routing (Turbo cloud override, LM Studio/vLLM/llama.cpp
  // runtime lookup) lives inside resolveOpenAICompatTarget — one seam.
  const target = resolvedTarget
    ?? await resolveOpenAICompatTarget(prepared.provider, prepared, prepared.model);
  if (!target) {
    // No usable target (e.g. ollama-cloud picked but no key configured,
    // or custom provider without baseURL). Surface the failure cleanly
    // by registering a no-op adapter that errors on first runTurn.
    throw new Error(`provider ${prepared.provider} has no usable OpenAI-compat target — check API key and base URL config`);
  }
  const finalTarget = target;
  prepared.localModelCapabilityProfile = localModelEvidenceForResolvedTarget(
    prepared.provider,
    finalTarget,
  );
  registerAdapterForOp(opId, () => {
    // The stable prefix (EXP-12c). Computed HERE, inside the lazy factory,
    // for the same reason the Anthropic split above is: the capability-aware
    // degradation pass and create-op's appends have all landed by now, so the
    // sections are the final ones. The system message is byte-stable for the
    // session — the only way a runtime that caches by token prefix, and
    // renders the tool schemas after the system text, can reuse the tools and
    // the history across user messages. The per-op sections are a history row
    // create-op seeded after the user's message.
    const adapter = createOpenAICompatAdapter({
      systemPrompt: stableSystemText(prepared, sessionId),
      model: prepared.model,
      baseURL: finalTarget.baseURL,
      apiKey: finalTarget.apiKey,
      temperature: prepared.temperature,
      reasoningEffort: prepared.reasoningEffort,
      sessionId,
      forcedToolChoice,
      onFirstRequest: (req) => { checkOpeningReadAhead(sessionId, req); },
    });
    // A model on this machine reads the chat's next opening while it is idle
    // (opening-read.ts, which says why no cloud provider does).
    if (readsOpeningAhead(prepared.provider, finalTarget.baseURL)) keepOpeningBuilder(sessionId, adapter);
    return adapter;
  });
}

/**
 * The system text a chat's adapter sends: the prompt's session-stable
 * sections when the model's prompt is split (local-prompt-split.ts; every
 * provider, less a local model that opts out), the whole prompt otherwise.
 * Read inside the adapter's lazy factory, once the sections are final.
 */
function stableSystemText(prepared: PreparedAgentRequest, sessionId: string): string {
  const split = localPromptSplit(prepared, sessionId);
  return split ? split.head : prepared.systemPrompt;
}

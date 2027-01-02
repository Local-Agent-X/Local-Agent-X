import { buildAnthropicRateLimitHint, normalizeAnthropicModel, anthropicUsesAdaptiveThinking, anthropicThinkingOffMode, anthropicMaxOutputTokens, planAnthropicReasoning } from "../anthropic-models.js";
import { API_BASE, ANTHROPIC_VERSION, convertMessages } from "./request.js";
import { connectTimeout } from "../providers/connect-timeout.js";
import {
  isDirectOAuthToken, unwrapDirectOAuthToken, buildOAuthHeaders,
  adoptRequiredClaudeCodeVersion, claudeCodeUserAgent, CLAUDE_CODE_SYSTEM_PREFIX, toOAuthWireName, fromOAuthWireName, renameToolUsesForOAuth,
} from "./oauth-direct.js";
import type { AnthropicMessage } from "./types.js";
import type { StreamEvent, StreamOptions } from "./types.js";
import {
  conversationCacheTtl, hasStableSystemSplit, markConversationCache, settledBreakpoints, splitSystemBlocks, toolsKeepBreakpoint, withSystemTail,
  type CacheTtl, type SystemBlock,
} from "./cache-breakpoints.js";
import { createLogger } from "../logger.js";
import { toAnthropicTools } from "../providers/shared/tool-shape.js";
import { deferSearchLoads } from "./deferred-tools.js";
import { CLAUDE_SEARCH_TOOL, claudeSearchPlan } from "./server-side-search.js";
import { newSseState, sseEvents } from "./stream-events.js";
import { PROGRESS_UPDATES_BETA, refusesProgressUpdates, thinkingDisplayFor, type ThinkingDisplay } from "./thinking-display.js";
import { providerErrorFieldsOf, readErrorBody } from "../provider-error.js";
import { recordProviderUsage } from "../providers/usage-windows.js";
import { keepAliveFor } from "./cache-keep-alive.js";
import { refuseCloudModelSend } from "../session/private-session.js";

const logger = createLogger("anthropic-client.stream-api");

// disableThinking on an always-on model (Fable 5 / Mythos 5) is a caller
// contract the API cannot honor: `{type: "disabled"}` returns a 400 and
// omitting the param runs adaptive anyway. Warn ONCE per model per process —
// the classifier path can fire many calls a minute — instead of letting a
// latency-sensitive caller silently keep paying thinking latency/tokens.
const warnedThinkingAlwaysOn = new Set<string>();

// An effort level NO lever on the model can express (`xhigh` before Opus 4.7,
// `medium`+ on a model with no effort dial, or above Opus 5's disabled-thinking
// ceiling) is dropped instead of 400'ing the turn — but never silently: the
// caller asked for a latency/cost profile it is not getting. Warn ONCE per
// model+level per process. A `low` request that the model expresses by omitting
// thinking instead is NOT lossy and does not warn.
const warnedEffortDropped = new Set<string>();

/** What a user reads when their Claude sign-in stopped being accepted and a
 *  refresh did not help. Exported so the test pins it against the UI label. */
export const SIGN_IN_AGAIN_MESSAGE =
  "Your Claude sign-in is no longer accepted by Anthropic (401), and refreshing it did not help. " +
  "Open Settings → AI & Models → Anthropic Authentication and click \"Sign in with Claude subscription\" to reconnect, then send your message again.";

type ForcedToolChoice = { type: "tool"; name: string } | { type: "any" };

/**
 * The tool_choice a request carries, and whether it must turn thinking off to
 * carry it. Anthropic takes a forced tool_choice ("tool" / "any") only with
 * thinking off, so a forced turn sends thinking off; on a model whose thinking
 * cannot be turned off (always-on) the force is dropped and the turn's
 * directive still says what to call. Sending both was a 400 that ended the turn
 * ("tool_choice ... not supported for this model", Opus 5.5, 2026-10-23).
 */
function planToolChoice(
  model: string,
  toolNames: readonly string[],
  forcedToolName: string | undefined,
  toolChoice: StreamOptions["toolChoice"],
): { toolChoice?: ForcedToolChoice; thinkingOff: boolean } {
  const wanted: ForcedToolChoice | undefined = forcedToolName && toolNames.includes(forcedToolName)
    ? { type: "tool", name: forcedToolName }
    : toolChoice === "required" && toolNames.length > 0 ? { type: "any" } : undefined;
  if (!wanted) return { thinkingOff: false };
  if (anthropicThinkingOffMode(model) === "always-on") {
    logger.warn(`${model} cannot take a forced tool_choice (its thinking is always on) — sending tool_choice auto`);
    return { thinkingOff: false };
  }
  return { toolChoice: wanted, thinkingOff: true };
}

/** The settled rows (StreamOptions.cacheFrontierIndexes) as indexes into the
 *  CONVERTED messages. convertMessages maps each message to at most one, in
 *  order, carrying state only forward, so converting the prefix up to a row
 *  yields exactly the converted prefix. */
function convertedSettled(messages: StreamOptions["messages"], indexes: readonly number[] | undefined): number[] {
  const out: number[] = [];
  for (const index of indexes ?? []) {
    if (index < 0 || index >= messages.length) continue;
    const n = convertMessages(messages.slice(0, index + 1)).length;
    if (n > 0) out.push(n - 1);
  }
  return out;
}

/** The conversation as it is marked, system tail included, with the settled
 *  rows that get a breakpoint (cache-breakpoints.ts settledBreakpoints). */
function conversationToMark(options: StreamOptions, converted: AnthropicMessage[]) {
  const { systemPrompt, systemStablePrefixLen, cacheConversation, messages, cacheFrontierIndexes } = options;
  const tailInMessages = !!options.systemTailInMessages && !!systemPrompt && hasStableSystemSplit(systemPrompt, systemStablePrefixLen);
  const rows = tailInMessages ? withSystemTail(converted, systemPrompt!.slice(systemStablePrefixLen)) : converted;
  const ephemeralTail = tailInMessages ? Math.max(1, options.ephemeralTailMessages ?? 0) : options.ephemeralTailMessages;
  const settled = settledBreakpoints(rows.length, cacheConversation, ephemeralTail, convertedSettled(messages, cacheFrontierIndexes));
  return { tailInMessages, rows, ephemeralTail, settled };
}

/** The request's `system` and `messages`, with the cache breakpoints where they
 *  pay (cache-breakpoints.ts). With systemTailInMessages and a valid split
 *  point, the system prompt's per-turn tail rides at the end of the
 *  conversation: the row it lands on is volatile, so at least one trailing row
 *  is ephemeral and the conversation breakpoint goes beneath it. */
/** The lifetime of the request's markers (cache-breakpoints.ts
 *  conversationCacheTtl): one for all of them, so none outlives one before it. */
function requestCacheTtl(options: StreamOptions, oauth: boolean): CacheTtl | undefined {
  return options.cacheConversation ? conversationCacheTtl(oauth) : undefined;
}

/** The tools marker: an hour whenever the system prompt splits (its stable
 *  part is on an hour), else the request's lifetime. */
function toolsCacheTtl(options: StreamOptions, oauth: boolean): CacheTtl | undefined {
  const { systemPrompt, systemStablePrefixLen } = options;
  return systemPrompt && hasStableSystemSplit(systemPrompt, systemStablePrefixLen) ? "1h" : requestCacheTtl(options, oauth);
}

/**
 * The request's tools as the wire carries them, with a map from each wire name
 * back to the caller's. On the OAuth wire, every tool name must be a bare or
 * `mcp__` identifier or the billing classifier meters the request as
 * extra-usage, so outbound names are rewritten and the reverse map serves the
 * tool_call events surfaced back. Claude's own search goes last when the turn
 * searches on it (server-side-search.ts).
 */
function wireTools(
  options: StreamOptions,
  view: ReturnType<typeof deferSearchLoads>,
  tools: StreamOptions["tools"],
  oauth: boolean,
  providerSearch: boolean,
): { wireToOriginal: Map<string, string>; requestTools: unknown[] | undefined } {
  // With a system prompt its marker covers the tools; without one the tools'
  // own is the only marker in front of the conversation, and stays.
  const marked = !options.systemPrompt && !oauth
    || toolsKeepBreakpoint(conversationToMark(options, view.messages).settled.length);
  const wireToOriginal = new Map<string, string>();
  if (oauth) {
    for (const tool of tools ?? []) wireToOriginal.set(toOAuthWireName(tool.name), tool.name);
  }
  const anthropicTools = view.tools
    ? toAnthropicTools(view.tools, {
        mapName: oauth ? toOAuthWireName : undefined,
        cacheControlLast: marked,
        cacheTtl: toolsCacheTtl(options, oauth),
        deferred: view.deferred,
      })
    : undefined;
  return { wireToOriginal, requestTools: providerSearch ? [...(anthropicTools ?? []), CLAUDE_SEARCH_TOOL] : anthropicTools };
}

function cachedPromptParts(options: StreamOptions, converted: AnthropicMessage[], oauth: boolean): { system: SystemBlock[] | undefined; messages: AnthropicMessage[] } {
  const { systemPrompt, systemStablePrefixLen, cacheConversation } = options;
  const ttl = requestCacheTtl(options, oauth);
  const { tailInMessages, rows, ephemeralTail, settled } = conversationToMark(options, converted);
  const own = systemPrompt ? splitSystemBlocks(systemPrompt, systemStablePrefixLen, tailInMessages, ttl) : undefined;
  const system: SystemBlock[] | undefined = oauth
    ? own
      ? [{ type: "text", text: CLAUDE_CODE_SYSTEM_PREFIX }, ...own]
      : [{ type: "text", text: CLAUDE_CODE_SYSTEM_PREFIX, cache_control: ttl ? { type: "ephemeral", ttl } : { type: "ephemeral" } }]
    : own;
  return {
    system,
    messages: markConversationCache(rows, cacheConversation, ephemeralTail, settled, ttl),
  };
}

/** The headers of a Messages request: the subscription's identity, or the API
 *  key's, with the betas this request needs. `bearer`: a refreshed token. */
function requestHeaders(token: string, oauth: boolean, adaptive: boolean, betas: readonly string[], bearer?: string): Record<string, string> {
  if (oauth) return buildOAuthHeaders(bearer ?? unwrapDirectOAuthToken(token), betas);
  // interleaved-thinking is GA (auto-enabled) under adaptive thinking; the
  // beta header is only meaningful for the legacy enabled-thinking models.
  const all = adaptive ? betas : ["interleaved-thinking-2025-05-14", ...betas];
  return {
    "Content-Type": "application/json",
    "x-api-key": token,
    "anthropic-version": ANTHROPIC_VERSION,
    ...(all.length > 0 ? { "anthropic-beta": all.join(",") } : {}),
  };
}

/** One POST to the Messages API. Every reply's headers say how much of the
 *  subscription's usage windows is spent, a refusal's included, and are kept
 *  for the theme overlay's gauge and the chat's plan usage (providers/usage-windows.ts). */
async function postMessages(headers: Record<string, string>, body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
  refuseCloudModelSend("The chat model", { provider: "anthropic", model: String(body.model ?? "") });
  const sentAt = Date.now();
  const response = await fetch(`${API_BASE}/v1/messages`, { method: "POST", headers, body: JSON.stringify(body), signal });
  recordProviderUsage("anthropic", response.headers, Date.now(), sentAt);
  return response;
}

/**
 * Send the request, and once more for each refusal a change on this side
 * answers. Returns the reply with the headers and the thinking display that
 * got it.
 *
 *  - A model whose claude-code version floor is above ours 400s naming the
 *    floor; adopt it and resend (see adoptRequiredClaudeCodeVersion). Checked
 *    before the 401 refresh so a retry that then 401s still refreshes.
 *  - A lane that refuses `display: "updates"` or its beta gets the request
 *    again as `"summarized"`, and so does every later one (thinking-display.ts).
 *  - A subscription token the API rejects is refreshed and the request sent
 *    again. Refresh used to run only when the STORED expiry had passed, so a
 *    token that died early (rotated by the Claude CLI, revoked, the file a
 *    stale copy) was re-sent unchanged on every turn until the user signed in
 *    again (a user's chat, 2026-09-21: 401 "Invalid bearer token" one minute
 *    after a working turn). The resolver never returns the rejected token, so
 *    this cannot loop.
 */
async function sendWithRecovery(
  token: string, oauth: boolean, adaptive: boolean, body: Record<string, unknown>, signal: AbortSignal,
): Promise<{ response: Response; headers: Record<string, string>; updates: boolean }> {
  let display = (body.thinking as { display?: ThinkingDisplay } | undefined)?.display;
  const betas = () => (display === "updates" ? [PROGRESS_UPDATES_BETA] : []);
  let headers = requestHeaders(token, oauth, adaptive, betas());
  let response = await postMessages(headers, body, signal);
  const refusal = async () => (response.status === 400 ? response.clone().text().catch(() => "") : "");
  const resend = async () => {
    await response.text().catch(() => undefined); // drain the refused reply before replacing it
    response = await postMessages(headers, body, signal);
  };
  if (oauth && adoptRequiredClaudeCodeVersion(await refusal(), headers["user-agent"])) {
    headers = { ...headers, "user-agent": claudeCodeUserAgent() };
    await resend();
  }
  if (display && refusesProgressUpdates(display, response.status, await refusal())) {
    display = "summarized";
    body.thinking = { type: "adaptive", display };
    headers = requestHeaders(token, oauth, adaptive, betas());
    await resend();
  }
  if (response.status === 401 && oauth) {
    const { getAnthropicDirectToken } = await import("../auth/anthropic.js");
    const fresh = await getAnthropicDirectToken({ rejected: unwrapDirectOAuthToken(token) }).catch(() => null);
    if (fresh) {
      headers = requestHeaders(token, oauth, adaptive, betas(), fresh);
      await resend();
    }
  }
  return { response, headers, updates: display === "updates" };
}

/** The request's thinking, temperature and effort fields, with a warning for
 *  each thing the caller asked for that the model cannot take. `forcedToolThinkingOff`:
 *  the turn's tool_choice needs thinking off (planToolChoice). */
function reasoningFields(options: StreamOptions, resolvedModel: string, adaptive: boolean, forcedToolThinkingOff: boolean): Record<string, unknown> {
  const { effort, disableThinking, temperature } = options;
  // Wire shape for "thinking off" — per-model, because omission is not a
  // universal off-switch (see anthropicThinkingOffMode).
  // Thinking + effort are ONE decision, resolved per model (planAnthropicReasoning
  // is the single source of truth). Deciding them apart is what put a voice turn
  // on the legacy budget_tokens arm at max_tokens 600 — an unconditional 400.
  const plan = planAnthropicReasoning(resolvedModel, { effort, disableThinking: disableThinking || forcedToolThinkingOff });
  const thinkingOff = plan.thinkingOff ? anthropicThinkingOffMode(resolvedModel) : null;
  if (thinkingOff === "always-on" && !warnedThinkingAlwaysOn.has(resolvedModel)) {
    warnedThinkingAlwaysOn.add(resolvedModel);
    logger.warn(`disableThinking has no effect on ${resolvedModel} — adaptive thinking cannot be turned off (explicit disable is rejected with a 400, omission runs adaptive); the call still pays thinking latency/tokens`);
  }
  const effortKey = `${resolvedModel}:${plan.unexpressibleEffort}`;
  if (plan.unexpressibleEffort && !warnedEffortDropped.has(effortKey)) {
    warnedEffortDropped.add(effortKey);
    logger.warn(`output_config.effort "${plan.unexpressibleEffort}" cannot be expressed on ${resolvedModel}${disableThinking ? " with thinking disabled" : ""} — the field is omitted and the request keeps this model's default reasoning behavior`);
  }
  return {
    // Thinking lets the model reason about blockers before acting. Adaptive
    // family (Fable 5, Opus 5, Opus 4.6/4.7/4.8, Sonnet 5, Sonnet 4.6): send
    // only `adaptive` — Fable 5, Opus 5, Opus 4.7/4.8 and Sonnet 5 reject
    // `temperature`/`budget_tokens` with a 400. Legacy models keep the
    // enabled+budget+temperature shape (the API requires temperature: 1 when
    // enabled thinking is on).
    // `display` is set because the default is "omitted", which streams every
    // thinking block with EMPTY text: "summarized" for readable reasoning (the
    // "Thinking" UI block), or "updates" on the models whose notes to the user
    // arrive as thinking blocks (thinking-display.ts picks, and says why).
    // Classifier calls opt out of thinking entirely: a yes/no verdict must not
    // burn seconds of reasoning tokens, and it wants deterministic temperature 0
    // — not the chat-tuned temperature 1 the enabled-thinking shape forces.
    // Turning thinking OFF is per-model wire shape (anthropicThinkingOffMode
    // is the one source of truth — no second model list here): Opus 5 /
    // Sonnet 5 / Opus 4.7/4.8 need an explicit {type: "disabled"} block
    // (on Opus 5 / Sonnet 5 omission runs ADAPTIVE — omitting was a silent
    // no-op that kept burning thinking latency/tokens); legacy + the 4.6
    // generation turn it off by omission; Fable 5 / Mythos 5 cannot turn it
    // off at all (warned above, param omitted so the request stays legal).
    // Temperature stays gated on the SAME `adaptive` predicate: a
    // classifier's temperature:0 forwarded to Fable 5 / Opus 5 / 4.7+ 400s
    // ("`temperature` is deprecated for this model") and nulls the verdict.
    ...(plan.thinkingOff
      ? {
          ...(thinkingOff === "disabled-block" ? { thinking: { type: "disabled" } } : {}),
          ...(temperature !== undefined && !adaptive ? { temperature } : {}),
        }
      : adaptive
        ? { thinking: { type: "adaptive", display: thinkingDisplayFor(resolvedModel, options.spokenReply) } }
        : { thinking: { type: "enabled", budget_tokens: 3000 }, temperature: 1 }),
    // Effort is a sibling of `thinking`, not a replacement: adaptive decides
    // WHETHER to think, effort caps HOW MUCH. `low` + adaptive is the
    // documented low-latency profile for a turn that also carries tools —
    // strictly better than disabling thinking, which can strand a tool call in
    // visible text. Nested under `output_config`; never a top-level field.
    ...(plan.effort ? { output_config: { effort: plan.effort } } : {}),
  };
}

/** The JSON payload of each SSE frame in a reply's body, as it arrives. */
async function* ssePayloads(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() || "";

    for (const part of parts) {
      for (const line of part.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6);
        if (data === "[DONE]") continue;

        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(data); } catch { continue; }
        yield parsed;
      }
    }
  }
}

export async function* streamViaAPI(options: StreamOptions): AsyncGenerator<StreamEvent> {
  const { token, model, messages, systemPrompt, maxTokens, toolChoice, forcedToolName, signal, systemStablePrefixLen } = options;
  // Subscription OAuth tokens reach the Messages API only when the request wears
  // Claude Code's identity (Bearer + betas + UA + system prefix). This is the
  // only subscription path that streams real thinking text. See oauth-direct.ts.
  const oauth = isDirectOAuthToken(token);
  // A turn that searches on Claude's own search sends it in LAX's web_search's place.
  const search = claudeSearchPlan(options.tools);
  const tools = search.tools;
  const resolvedModel = normalizeAnthropicModel(model, oauth ? "subscription" : "api");
  // max_tokens is REQUIRED on every Messages request. When the caller doesn't set
  // one, derive it from the model's real output ceiling — NOT a flat legacy
  // 8192, which truncated large single-turn generations (an app build emitting a
  // whole file in one write hit stop_reason:max_tokens and shipped the starter).
  // Streaming (this path) makes a 128K ceiling safe. Single source of truth:
  // anthropicMaxOutputTokens.
  const resolvedMaxTokens = maxTokens ?? anthropicMaxOutputTokens(resolvedModel);
  const adaptive = anthropicUsesAdaptiveThinking(resolvedModel);
  const force = planToolChoice(resolvedModel, (tools ?? []).map(t => t.name), forcedToolName, toolChoice);
  const reasoning = reasoningFields(options, resolvedModel, adaptive, force.thinkingOff);

  // Fail fast if the caller already cancelled before we started.
  if (signal?.aborted) {
    yield { type: "error", error: "Anthropic request aborted before dispatch" };
    return;
  }

  // Tools tool_search loaded go deferred and load inline, so a load never
  // rewrites the front of the prompt (deferred-tools.ts).
  const view = deferSearchLoads(resolvedModel, convertMessages(messages), tools, oauth ? toOAuthWireName : undefined);

  // A person's chat: its cache is kept warm while they are away (cache-keep-alive.ts).
  const warm = keepAliveFor(options, resolvedModel, oauth, requestCacheTtl(options, oauth));

  const body: Record<string, unknown> = {
    model: resolvedModel,
    max_tokens: resolvedMaxTokens,
    // OAuth routing keys on the system prompt STARTING with the Claude Code
    // identity block; prepend it as a separate text block so the caller's own
    // system prompt still applies verbatim below it.
    //
    // Prompt caching: the LAST system block carries a cache_control breakpoint,
    // extending the cached prefix from tools-only (see the tools marker below)
    // to tools + system. Prefix order is tools → system → messages, so this one
    // marker covers both tiers.
    //
    // Why ONE breakpoint and not a stable/volatile two-block split: the prompt
    // from build-system-prompt.ts IS ordered stable-first (SystemPromptBuilder
    // emits static sections — base prompt, runtime, App Map, AGENTS.md, tool
    // guidance, project catalog — before the dynamic ones), and the static
    // prefix is the large majority of the bytes. But the churn (memory context
    // blocks, background-completion notices, turn directives) is appended into
    // the SAME string, and caching is block-granular: with one block, a changed
    // tail misses the whole system tier. A two-block split needs the stable/
    // volatile boundary to survive the string-typed systemPrompt seam, and that
    // string also feeds the CLI proxy path (stream-cli/, subscription auth) —
    // a marker would leak verbatim into those prompts. Deferred until the seam
    // carries structured parts. The single breakpoint still pays for itself:
    // within a turn's agentic tool loop every iteration re-sends a byte-
    // identical system prompt, so all iterations after the first read the
    // whole tools+system prefix at 0.1×. Cross-turn requests miss when the
    // dynamic sections change (expected) and re-write at 1.25×.
    //
    // Empty-system guard: the API rejects an empty text block, so an empty
    // systemPrompt must not become one. API-key path → omit `system` entirely;
    // OAuth path → identity block only, carrying the breakpoint itself (the
    // identity prefix is load-bearing for OAuth routing and never empty).
    //
    // Stable/volatile split (systemStablePrefixLen): callers that CAN name the
    // byte boundary between their stable prefix and per-turn tail (the voice
    // path assembles the prompt from typed sections) get two blocks — the
    // breakpoint moves onto the stable block so tail churn no longer misses
    // the whole system tier. The single-string seam that deferred this for
    // text chat is unchanged; a number survives it where a marker couldn't.
    ...cachedPromptParts(options, view.messages, oauth),
    stream: true,
    ...reasoning,
  };

  const { wireToOriginal, requestTools } = wireTools(options, view, tools, oauth, search.providerSearch);
  if (oauth) renameToolUsesForOAuth(body.messages as AnthropicMessage[]);
  if (requestTools?.length) {
    // Anthropic prompt caching: mark the LAST tool with cache_control to
    // cache the entire tools array (everything above the marker). First
    // turn pays 1.25× base for cache-write; subsequent turns within the
    // 5-min TTL pay 0.1× base for cache-read. selectTools() now ships the
    // FILTERED set (not the whole inventory) and the deferred-tool manifest
    // (build-system-prompt.ts) names the rest, so this cached block — and its
    // cold-write — is sized to the tools actually loaded this turn.
    body.tools = requestTools;
    const forced = force.toolChoice;
    if (forced) body.tool_choice = forced.type === "tool" && oauth ? { ...forced, name: toOAuthWireName(forced.name) } : forced;
  }

  // Connect timeout (60s) bounds ONLY the request/headers phase; it is cleared
  // the instant the response starts streaming. Otherwise a generation longer
  // than 60s is aborted mid-stream and a complete answer is truncated into an
  // error. The caller's external cancel signal stays wired for the whole stream
  // (below) so barge-in / op-cancel still aborts immediately.
  const conn = connectTimeout(60_000, signal, "Anthropic");

  let externalAbortHandler: (() => void) | null = null;
  try {
    const { response, headers, updates } = await sendWithRecovery(token, oauth, adaptive, body, conn.signal);
    conn.clear();

    if (!response.ok) {
      const { text: errorText, fields } = await readErrorBody(response);
      if (response.status === 401 && oauth) {
        // Nothing left to retry with. The message names the control as the
        // UI labels it (public/app.html "Anthropic Authentication"), because
        // recovery text a user follows is a UI contract.
        yield { type: "error", error: SIGN_IN_AGAIN_MESSAGE, statusCode: 401 };
        return;
      }
      // The OAuth-direct token shape isn't recognized by usesAnthropicSubscriptionAuth;
      // pass an `oauth:`-shaped marker so a 429 still gets the subscription hint.
      const hint = buildAnthropicRateLimitHint(response.status, oauth ? "oauth:direct" : token);
      // The status, the wait it asked for (retry-after, anthropic-ratelimit-*-reset)
      // and its error type ("overloaded_error") ride beside the message.
      yield { type: "error", error: `Anthropic ${response.status}: ${errorText.slice(0, 500)}${hint}`, ...fields };
      return;
    }

    if (!response.body) {
      yield { type: "error", error: "No response body" };
      return;
    }

    const reader = response.body.getReader();
    // Wire the caller's signal to cancel the body reader so mid-stream
    // aborts (barge-in, op cancel) release the worker immediately
    // instead of blocking until the stream closes naturally.
    if (signal) {
      if (signal.aborted) {
        void reader.cancel().catch(() => {});
      } else {
        externalAbortHandler = () => { void reader.cancel().catch(() => {}); };
        signal.addEventListener("abort", externalAbortHandler, { once: true });
      }
    }
    const s = newSseState(updates);
    const toolName = (wire: string) => (oauth ? fromOAuthWireName(wire, wireToOriginal) : wire);

    for await (const parsed of ssePayloads(reader)) yield* sseEvents(parsed, s, toolName);
    const { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, stopReason } = s;

    // Diagnostic only: logs why a non-normal response ended. The adapter
    // (canonical-loop/adapters/anthropic) owns what the loop does about it.
    const { classifyAnthropicResponse, logClassification } = await import("../response-classifier.js");
    logClassification("anthropic", resolvedModel, classifyAnthropicResponse({
      hasText: s.sawText, hasToolCalls: s.sawToolCall, stopReason, inputTokens, outputTokens, responseText: s.responseText,
    }));
    // Cache observability: hit ratio = read / (read + creation + input). The
    // three terms partition the full prompt (input_tokens EXCLUDES the cached
    // prefix), so this is "fraction of the prompt served from cache". Debug
    // level — one line per call, visible under LAX_LOG_LEVEL=debug.
    if (cacheReadTokens !== undefined || cacheCreateTokens !== undefined) {
      const read = cacheReadTokens ?? 0;
      const total = read + (cacheCreateTokens ?? 0) + inputTokens;
      const ratio = total > 0 ? read / total : 0;
      logger.debug(`[cache] model=${resolvedModel} read=${read} created=${cacheCreateTokens ?? 0} uncached=${inputTokens} hit-ratio=${(ratio * 100).toFixed(1)}%`);
    }
    warm?.arm(body, headers, s);
    yield {
      type: "done", usage: { inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens }, stopReason,
      ...(s.thinkingBlocks.length > 0 ? { thinkingBlocks: s.thinkingBlocks } : {}),
    };
  } catch (e) {
    yield { type: "error", error: `Anthropic error: ${(e as Error).message?.slice(0, 300)}`, ...providerErrorFieldsOf(e) };
  } finally {
    conn.clear();
    if (externalAbortHandler && signal) {
      signal.removeEventListener("abort", externalAbortHandler);
    }
  }
}

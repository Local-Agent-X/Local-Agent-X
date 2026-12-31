/**
 * classifyWithLLM — shared abstraction for short-form LLM-as-classifier calls.
 *
 * Pattern: regex (cheap) decides obvious yes/no. Maybe-cases escalate here for
 * an LLM second opinion.
 *
 * **Provider policy (revised 2026-10-23):** uses the user's CURRENTLY-SELECTED
 * provider AND model — whatever they're chatting on. It used to drop to the
 * provider's fast tier (registry `backgroundModel`) so a yes/no verdict would
 * not burn a reasoner's chain-of-thought (grok-4.3 timed out every call,
 * 2026-06-26), but that tier is a model the account may not serve: a ChatGPT
 * plan refuses gpt-5.4-mini, and every classifier on Codex did nothing
 * (2026-10-23). Side work runs on the model the user is on (owner, 2026-09-23);
 * a routing call keeps its reasoning low instead (the Codex branch's effort
 * "low", Anthropic's thinking off where the model allows). Still no cross-provider
 * fallback (no Haiku/Sonnet on a Codex turn) — that broke the multi-user-app
 * guarantee and produced the dark-mode-freeze bug (5+ Anthropic-only
 * classifier calls fired on a Codex turn, hanging the UI for tens of seconds
 * after the actual reply finished).
 *
 * Provider routing mirrors `src/memory/curate-classifier.ts`:
 *   - Anthropic (CLI OAuth or API key) → streamAnthropicResponse
 *   - Codex (subscription bearer)      → streamCodexResponse
 *   - OpenAI (API key)                 → llm-dispatch openai
 *   - Ollama / local                   → llm-dispatch ollama
 *   - xAI                              → llm-dispatch xai
 *   - Gemini / Ollama cloud / custom   → llm-dispatch, the OpenAI wire at the
 *                                        address chat uses
 *
 * Reading the active provider: delegated to the shared
 * `resolveProviderContext` helper (src/providers/), the single source of
 * truth for "settings → provider + credential" that the chat seam also
 * routes through. Model defaulting stays here (see MODEL_FALLBACKS), for a
 * provider context that names no model. Each
 * classifier call re-resolves at firing time so a provider switch in the UI
 * takes effect on the next classifier invocation.
 */

import { judgmentProviderInScope, noteJudgmentSilence } from "./judgment-provider-scope.js";
import { createLogger, type Logger } from "../logger.js";
import { resolveProviderContext } from "../providers/resolve-provider-context.js";
import { chatRuntimeFor, resolveBackgroundModel } from "../providers/background-model.js";
import { JUDGMENT_STREAMS, resolveProviderCall } from "./classify-with-llm-dispatch.js";
import type { LLMProvider } from "../llm-dispatch.js";
import { noteModelAsk } from "../llm-dispatch/ask-watch.js";
import type { ProviderId } from "../providers/provider-ids.js";
import { PROVIDERS } from "../providers/registry.js";

// Aggressive default timeout. These classifiers shape signal quality but
// aren't load-bearing — every call site already has a regex/heuristic
// fallback that kicks in on null/error. So the perf budget for each
// classifier should be small. 1.5s = "fast provider returns, slow provider
// gives up gracefully." On Codex the underlying streamCodexResponse may
// have a longer cold-start; abortion via AbortController unblocks the
// caller even if the upstream stream eventually completes in background.
// 8s budget. The Anthropic CLI/OAuth subprocess on Windows is the long
// pole — cold spawn 2-3s + Opus first-byte 1-2s + body 1-2s easily
// crosses 5s. The race is non-blocking on success (resolves on
// first-finish), so this ceiling only adds latency on calls that would
// have failed anyway. With 5s the intent classifier hit wallclock on
// every Anthropic chat turn — observed in soak logs 2026-05-14.
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_RESPONSE_CHARS = 800;

export type ClassifierRole = "review" | "routing";

export interface ClassifyOptions<T> {
  /** Logical name for telemetry / env-disable. e.g. "follow-up", "claim-verify". */
  category: string;
  /** Full system prompt. Must instruct the model to reply in the shape `parse` expects. */
  systemPrompt: string;
  /** User-side payload — usually the message + relevant context as a single string. */
  userPrompt: string;
  /** Parser: turn raw model text into T or null on shape mismatch. */
  parse: (raw: string) => T | null;
  /** Hard upper bound (ms). Default 4000. */
  timeoutMs?: number;
  /** Override the model for this classifier. Default: the provider's background (non-reasoning) model. */
  model?: string;
  /**
   * What the answer is FOR, which decides the model when `model` isn't given.
   * Required, so no call site can end up judging on a weaker model by default.
   *
   * - "review": the answer judges, summarizes, or constrains the worker's own
   *   work (audits, probes, summaries, bans, refusal votes). It runs on the
   *   model doing the work, never a smaller one; a review that cannot run
   *   returns null and the caller skips the check.
   * - "routing": cheap triage whose mistake cannot block or mislead the work
   *   (memory writes, recall filtering, intent tags). It runs on the chat
   *   model too, with its reasoning kept low where the provider allows.
   */
  role: ClassifierRole;
  /** Stop reading the stream after this many chars (cheap circuit-break for runaway responses). Default 800. */
  maxResponseChars?: number;
  /** Disable via env var — caller's choice of name (e.g. "LAX_CLAIM_CLASSIFIER"). Set to "0" to skip. */
  envDisableVar?: string;
  /** A build's judgment (advisor, chunk review, scenario judge, step
   *  planner). On a local model it waits for the model instead of skipping,
   *  and streams: stopped when tokens stop, not at `timeoutMs`, which then
   *  holds for hosted providers only (llm-dispatch/stream-liveness.ts). */
  buildJudgment?: boolean;
  /** The caller's own cancellation. A call it gave up says nothing about the
   *  classifier, so it never counts toward the breaker below. */
  signal?: AbortSignal;
  /**
   * Explicit escape hatch from the "never cross-provider" policy documented
   * above. Every other caller leaves this undefined and gets the existing
   * behavior byte-for-byte: resolveProviderContext() on the user's active
   * chat provider. When set, THIS call alone skips that resolution and runs
   * against the given provider/credential/model instead — for the one
   * deliberately opt-in caller (the regression-audit gate) that a user has
   * explicitly configured a second, independent audit provider for, and for
   * one that must run on a given chat's own model where that chat is pinned to
   * another than the settings name (owner-now-says.ts). Never set
   * this to silently route around a provider failure; that is exactly the
   * dark-mode-freeze class of bug this file's policy exists to prevent.
   */
  providerOverride?: { provider: string; apiKey: string; model: string };
}

/**
 * Per-provider model floor for classifiers when the user has NOT configured
 * an explicit model in settings.json. Classifiers shape signal quality but
 * aren't load-bearing, so they default to a cheaper model than chat (which
 * uses the capable registry default). Only the streaming clients
 * (anthropic/codex) strictly need a value here — `dispatch()` self-defaults
 * the OpenAI-compat providers (openai→gpt-4o-mini, ollama→llama3:8b,
 * xai→grok-4.3), so they're listed for clarity/parity but a "" model reaches
 * the same place. Mirrors the old hand-rolled defaults 1:1.
 */
const MODEL_FALLBACKS: Record<string, string> = {
  anthropic: "claude-sonnet-4-6",
  "anthropic-api": "claude-sonnet-4-6",
  codex: PROVIDERS.codex.defaultModel,
  openai: "gpt-4o-mini",
  ollama: "llama3:8b",
  local: "llama3:8b",
};

/**
 * Circuit breaker per (provider, model).
 *
 * Every gate calls this module independently, and each one discovers an
 * unreachable classifier by waiting out its own full budget. Live 2026-09-16,
 * one local op's tail: oracle-probe burned its 40s wallclock, then spec-audit
 * returned empty, then regression-audit returned empty — three gates, ~76s,
 * and all three logged "gate is a no-op for this op". The verdicts were never
 * coming; only the waiting was real.
 *
 * So the first few failures are paid for and the rest of the cooldown is free:
 * callers get their null immediately and fall back to the heuristic they
 * already have. This is the SAME outcome as before, minus the wait — it can't
 * suppress a verdict that would otherwise have arrived, because it only opens
 * after the classifier has already failed to produce one.
 *
 * A cold-skip does NOT count: that path means the model isn't resident yet,
 * which the warm it kicks off is already fixing. A parse failure doesn't count
 * either — the classifier answered, promptly; that's a prompt problem, not an
 * availability one, and another caller's prompt may parse fine.
 */
const BREAKER_TRIP_AFTER = 3;
/** How long calls to a (provider, model) pause once the breaker opens. */
export const BREAKER_COOLDOWN_MS = 60_000;
const breakers = new Map<string, { failures: number; openedAt: number }>();

const breakerKey = (provider: string, model: string) => `${provider}|${model}`;

function breakerIsOpen(provider: string, model: string, logger: Logger): boolean {
  const state = breakers.get(breakerKey(provider, model));
  if (!state || state.failures < BREAKER_TRIP_AFTER) return false;
  if (Date.now() - state.openedAt >= BREAKER_COOLDOWN_MS) {
    // Cooldown elapsed: let ONE call through to re-probe. It either succeeds
    // (reset) or fails (re-opens for another cooldown).
    state.failures = BREAKER_TRIP_AFTER - 1;
    return false;
  }
  logger.info(`skipped: ${provider}/${model} produced no verdict ${state.failures}x — breaker open`);
  return true;
}

function noteClassifierFailure(provider: string, model: string, logger: Logger): void {
  const key = breakerKey(provider, model);
  const state = breakers.get(key) ?? { failures: 0, openedAt: 0 };
  state.failures += 1;
  state.openedAt = Date.now();
  breakers.set(key, state);
  if (state.failures === BREAKER_TRIP_AFTER) {
    logger.warn(`${provider}/${model} produced no verdict ${state.failures}x — pausing classifier calls for ${BREAKER_COOLDOWN_MS / 1000}s`);
  }
}

function noteClassifierSuccess(provider: string, model: string): void {
  breakers.delete(breakerKey(provider, model));
}

/** Test seam: forget every breaker so one case can't leak into the next. */
export function resetClassifierBreakers(): void {
  breakers.clear();
}

export async function classifyWithLLM<T>(opts: ClassifyOptions<T>): Promise<T | null> {
  const logger = createLogger(`classifier.${opts.category}`);
  noteModelAsk();

  if (opts.envDisableVar && process.env[opts.envDisableVar] === "0") {
    logger.debug(`disabled via ${opts.envDisableVar}=0 — returning null`);
    return null;
  }

  let ctx: { provider: string; apiKey: string; model: string } | null;
  // A build's judgment runs on the build's boss (judgment-provider-scope.ts).
  const boss = !opts.providerOverride && opts.buildJudgment ? await judgmentProviderInScope() : undefined;
  if (opts.providerOverride || boss) {
    ctx = (opts.providerOverride ?? boss)!;
    logger.info(`provider override → ${ctx.provider}${boss ? " (the build's boss)" : ""}`);
  } else {
    ctx = await resolveProviderContext();
  }
  if (!ctx) {
    logger.debug(`no provider context (no credentialed provider) — returning null`);
    return null;
  }
  const { provider, apiKey } = ctx;
  // Model precedence: explicit per-call override > the user's chat model (a
  // local pin for a local provider). Never cross-provider, never a smaller
  // model the account may not serve. Which model: background-model.ts.
  const legacyFallbackModel = ctx.model || MODEL_FALLBACKS[provider] || "";
  // The build's boss is the model the owner picked, never a smaller sibling.
  const explicitModel = opts.model || ((opts.role === "review" || boss) && ctx.model) || "";
  const background = explicitModel
    ? null
    : await resolveBackgroundModel(provider as ProviderId, legacyFallbackModel);
  let model = explicitModel || background!.model;
  let certifiedLocalTarget = background?.certifiedLocalTarget;
  if (certifiedLocalTarget) {
    const { isCertifiedLocalClassifierTargetCurrent } = await import("../local-runtimes/index.js");
    if (!isCertifiedLocalClassifierTargetCurrent(certifiedLocalTarget)) {
      return null;
    }
  }
  // A classifier on the local chat model (no pin, or a review) goes where chat goes.
  const chatRuntime = background?.chatRuntime
    ?? (provider === "local" && !certifiedLocalTarget && model === ctx.model ? await chatRuntimeFor(model) : undefined);

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // The build's boss got no answer back: the build checks whether it is down.
  const silent = (): null => { if (boss) noteJudgmentSilence({ ...boss, model }); return null; };
  const noVerdict = (): null => {
    if (opts.signal?.aborted) return null;
    noteClassifierFailure(provider, model, logger);
    return silent();
  };
  if (opts.signal?.aborted) return null;
  if (breakerIsOpen(provider, model, logger)) return silent();
  const maxChars = opts.maxResponseChars ?? DEFAULT_MAX_RESPONSE_CHARS;
  // Server-side output budget for the dispatch()-based providers, derived from
  // the same knob as the reader-side cut. The old hard-coded 400 silently
  // TRUNCATED any long-form classifier output (an acceptance probe) mid-line —
  // the reader-side maxResponseChars can't help when the server already cut the
  // stream. ~3 chars/token keeps headroom for code (denser than prose).
  const maxTokens = Math.max(400, Math.ceil(maxChars / 3));

  // A local build judgment is bounded by its stream (stream-liveness.ts), so
  // neither the abort timer nor the wallclock race below cuts it.
  const streamed = !!opts.buildJudgment && JUDGMENT_STREAMS[provider as LLMProvider];
  const ac = new AbortController();
  const timer = streamed ? undefined : setTimeout(() => ac.abort(), timeoutMs);
  const linkedSignal = opts.signal
    ? linkAbortSignals(opts.signal, ac.signal)
    : ac.signal;

  // Hard wallclock race: wraps every call below in Promise.race against a
  // timeout that resolves with null. We learned (2026-05-06) that the
  // underlying provider clients (especially streamAnthropicResponse via the
  // claude CLI) don't reliably honor AbortController.signal — the await on
  // their async iterator keeps hanging until the upstream process actually
  // ends, which for cold-start CLI spawns can be 30-60 seconds. Without
  // this race, a "1.5s timeout" was actually waiting tens of seconds before
  // returning. The race guarantees the wrapper returns within timeoutMs no
  // matter what the upstream does. The underlying call may still complete
  // in background — we just don't wait for it.
  const RACE_SENTINEL = Symbol("classifier-race-timeout");
  const wallclock = new Promise<typeof RACE_SENTINEL>((resolve) => {
    if (!streamed) setTimeout(() => resolve(RACE_SENTINEL), timeoutMs);
  });

  try {
    let response: string | null = null;

    // Branch bodies live in classify-with-llm-dispatch.ts (pure extraction,
    // see its header). The result is TAGGED, not a bare nested promise — see
    // that module's header for why a plain `Promise<Promise<T> | null>`
    // return would have silently flattened away the wallclock race below.
    const resolved = await resolveProviderCall({
      provider, apiKey, model,
      systemPrompt: opts.systemPrompt, userPrompt: opts.userPrompt, role: opts.role,
      maxChars, maxTokens, timeoutMs, defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
      linkedSignal, callerSignal: opts.signal, certifiedLocalTarget, chatRuntime, logger, buildJudgment: opts.buildJudgment,
    });
    if (resolved.kind === "skip") return null;
    const providerCall = resolved.promise;

    // Race the provider call against the wallclock. Whoever finishes first
    // wins. If wallclock wins, we return null and the caller falls back to
    // its regex/heuristic verdict; the actual provider call keeps running
    // in background to completion (it'll eventually resolve and the result
    // is silently discarded — the abort signal still fires, helping the
    // call short-circuit if its provider honors signals).
    const raced = await Promise.race([providerCall, wallclock]);
    if (raced === RACE_SENTINEL) {
      logger.info(`wallclock timeout at ${timeoutMs}ms (provider=${provider})`);
      // Best-effort: drop the orphan promise rejection if the provider call
      // eventually fails. We don't want it to surface as an unhandled rejection.
      providerCall.catch(() => {});
      return noVerdict();
    }
    response = raced;

    if (!response || !response.trim()) {
      if (!opts.signal?.aborted) logger.warn(`empty response`);
      return noVerdict();
    }

    const parsed = opts.parse(response);
    if (parsed === null || parsed === undefined) {
      logger.warn(`parse failed: "${response.slice(0, 200)}"`);
      return null;
    }
    noteClassifierSuccess(provider, model);
    return parsed;
  } catch (e) {
    const msg = (e as Error).message || "";
    if (msg.includes("aborted") || msg.includes("AbortError")) {
      logger.info(`timed out after ${timeoutMs}ms (provider=${provider})`);
    } else {
      logger.warn(`call failed (provider=${provider}): ${msg}`);
    }
    return noVerdict();
  } finally {
    clearTimeout(timer);
  }
}

// Convenience wrappers (classifyYesNo / parseYesNoReason /
// classifyYesNoWithReason / classifyJson) moved to classify-conveniences.ts,
// thin shapes over the engine above. Re-exported so existing
// `import { classifyYesNo } from "./classify-with-llm.js"` sites keep working.
export {
  classifyYesNo,
  parseYesNoReason,
  classifyYesNoWithReason,
  classifyJson,
} from "./classify-conveniences.js";

function linkAbortSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (a.aborted || b.aborted) ac.abort();
  else {
    a.addEventListener("abort", onAbort, { once: true });
    b.addEventListener("abort", onAbort, { once: true });
  }
  return ac.signal;
}

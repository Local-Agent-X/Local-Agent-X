export type AnthropicAuthMode = "api" | "subscription";

function stripAnthropicPrefix(model: string): string {
  return model.trim().replace(/^anthropic\//i, "");
}

/** A dated snapshot suffix, and the only suffix that means "same model": `-20260922`. */
const DATED_SNAPSHOT = /^-\d{8}$/;

/**
 * True when `model` IS `ref`, or a dated snapshot of it.
 *
 * The suffix must be a DATE. Anthropic encodes dotted versions with a hyphen
 * too, so the older `startsWith(`${ref}-`)` read `claude-opus-5-5` as a
 * snapshot of `claude-opus-5` and silently rewrote Opus 5.5 into Opus 5 —
 * wrong rate, wrong cache rate, and a `thinking: {type: "disabled"}` on a
 * model that 400s on it. Every future x.y release collides the same way
 * (`claude-fable-5-1`, `claude-mythos-5-1`), so the rule is fixed here rather
 * than patched per model.
 */
function matchesModelRef(model: string, refs: string[]): boolean {
  return refs.some((ref) => model === ref || (model.startsWith(ref) && DATED_SNAPSHOT.test(model.slice(ref.length))));
}

/**
 * Normalize Anthropic model ids so older saved settings and mixed alias styles
 * still resolve to the current runtime ids Anthropic accepts.
 */
export function normalizeAnthropicModel(model: string, mode: AnthropicAuthMode = "api"): string {
  const trimmed = stripAnthropicPrefix(model);
  if (!trimmed) return "claude-sonnet-4-6";

  const lower = trimmed.toLowerCase();

  // Opus 5.6 / Sonnet 5.6 — the current Opus and Sonnet, at the 5.5 models'
  // prices and 1M/128K shape. Thinking is always on and effort defaults to
  // `medium` on both. A replayed thinking block whose earlier context changed
  // is a 400 on every account; the adapter resends that step without replay
  // (canonical-loop/adapters/anthropic.ts, consumeWithReplay).
  if (matchesModelRef(lower, ["claude-opus-5-6", "claude-opus-5.6"]) || lower === "claude-opus-5-6[1m]") return "claude-opus-5-6";
  if (matchesModelRef(lower, ["claude-sonnet-5-6", "claude-sonnet-5.6"]) || lower === "claude-sonnet-5-6[1m]") return "claude-sonnet-5-6";
  // Opus 5.5 — the previous Opus (1M context, 128K output, $4/$20). Adaptive
  // thinking is ALWAYS ON: unlike Opus 5, `{type: "disabled"}` is rejected
  // outright, and the API's default effort drops to `medium`. Tested BEFORE
  // the opus-5 branch below — see matchesModelRef for why the order matters.
  if (matchesModelRef(lower, ["claude-opus-5-5", "claude-opus-5.5"]) || lower === "claude-opus-5-5[1m]") return "claude-opus-5-5";
  // Fable 5.2 — the current Fable ($8/$40, cache reads $0.20; 1M/128K, thinking
  // always on). Its history-editing check binds replayed thinking blocks on
  // every account (anthropicBindsThinkingToHistory).
  if (matchesModelRef(lower, ["claude-fable-5-2", "claude-fable.5.2"]) || lower === "claude-fable-5-2[1m]") return "claude-fable-5-2";
  // Mythos 5.2 — same price and 1M/128K shape as Fable 5.2 (LiteLLM, 2026-11-23).
  if (matchesModelRef(lower, ["claude-mythos-5-2", "claude-mythos.5.2"]) || lower === "claude-mythos-5-2[1m]") return "claude-mythos-5-2";
  // Fable 5.1 / Mythos 5.1 — same 1M/128K/always-on shape as their .0 siblings
  // under their own ids. Listed so the dated-snapshot rule can't leave them
  // unnormalized and falling back to the 8K output floor.
  if (matchesModelRef(lower, ["claude-fable-5-1", "claude-fable.5.1"]) || lower === "claude-fable-5-1[1m]") return "claude-fable-5-1";
  if (matchesModelRef(lower, ["claude-mythos-5-1", "claude-mythos.5.1"]) || lower === "claude-mythos-5-1[1m]") return "claude-mythos-5-1";
  // Fable 5 — 1M context. Always-on thinking; the request layer must not send
  // budget_tokens/temperature on this id.
  if (matchesModelRef(lower, ["claude-fable-5", "claude-fable.5"]) || lower === "claude-fable-5[1m]") return "claude-fable-5";
  // Sonnet 5.5 / Haiku 5.5 (1M context, 128K output). Own ids, matched before
  // Sonnet 5 so the dotted alias never lands on Sonnet 5's request shape.
  if (matchesModelRef(lower, ["claude-sonnet-5-5", "claude-sonnet-5.5"]) || lower === "claude-sonnet-5-5[1m]") return "claude-sonnet-5-5";
  if (matchesModelRef(lower, ["claude-haiku-5-5", "claude-haiku-5.5"])) return "claude-haiku-5-5";
  // Sonnet 5 — Claude 5 balanced tier (1M context). Same adaptive-only request
  // shape as Fable 5: the request layer must not send budget_tokens/temperature.
  if (matchesModelRef(lower, ["claude-sonnet-5", "claude-sonnet.5"]) || lower === "claude-sonnet-5[1m]") return "claude-sonnet-5";
  // Opus 5 — Claude 5 Opus tier (1M context, native default). Adaptive-only like
  // the rest of the Claude 5 family, with one extra wrinkle: thinking is ON when
  // the request omits it (4.8/4.7 ran thinking-off), and disabling it is only
  // legal at effort `high` or below. Same $5/$25 as 4.8.
  if (matchesModelRef(lower, ["claude-opus-5", "claude-opus.5"]) || lower === "claude-opus-5[1m]") return "claude-opus-5";
  // 4.8 family (May 2026 — Opus 4.8 ships with 1M context)
  if (matchesModelRef(lower, ["claude-opus-4-8", "claude-opus-4.8"]) || lower === "claude-opus-4-8[1m]") return "claude-opus-4-8";
  // 4.7 family (April 2026 — Opus 4.7 ships with 1M context)
  if (matchesModelRef(lower, ["claude-opus-4-7", "claude-opus-4.7"]) || lower === "claude-opus-4-7[1m]") return "claude-opus-4-7";
  if (matchesModelRef(lower, ["claude-sonnet-4-6", "claude-sonnet-4.6"])) return "claude-sonnet-4-6";
  if (matchesModelRef(lower, ["claude-opus-4-6", "claude-opus-4.6"])) return "claude-opus-4-6";
  if (matchesModelRef(lower, ["claude-sonnet-4-5", "claude-sonnet-4.5"]) || lower === "claude-sonnet-4-5-20250929") return "claude-sonnet-4-5";
  if (matchesModelRef(lower, ["claude-opus-4-5", "claude-opus-4.5"]) || lower === "claude-opus-4-5-20251101") return "claude-opus-4-5";
  if (matchesModelRef(lower, ["claude-haiku-4-5", "claude-haiku-4.5"]) || lower === "claude-haiku-4-5-20251001") return "claude-haiku-4-5";

  // Subscription auth in third-party tools is happiest with the current
  // Claude 4.6/4.5 aliases rather than older snapshot ids.
  if (mode === "subscription") {
    if (lower === "claude-sonnet-4-20250514" || lower === "claude-sonnet-4-0" || lower === "claude-sonnet-4.0" || lower === "claude-sonnet-4") {
      return "claude-sonnet-4-6";
    }
    if (lower === "claude-opus-4-20250514" || lower === "claude-opus-4-0" || lower === "claude-opus-4.0" || lower === "claude-opus-4") {
      return "claude-opus-4-6";
    }
    if (lower === "claude-haiku-4-20250514" || lower === "claude-haiku-4") {
      return "claude-haiku-4-5";
    }
  }

  return trimmed;
}

/**
 * True for model families that use ADAPTIVE thinking on the Messages API:
 * Fable 5, Mythos 5, Opus 5, Opus 4.6/4.7/4.8, Sonnet 5, Sonnet 4.6. For these
 * the request must send `thinking: {type: "adaptive"}` and must NOT send
 * `temperature`, `top_p`, `top_k`, or `budget_tokens` — Fable 5, Opus 5, Opus
 * 4.7/4.8, and Sonnet 5 return a 400 on any of them (4.6/Sonnet 4.6 accept them
 * but adaptive is the supported path). Older models (Opus 4.5, Sonnet 4.5, Opus
 * 4.0, Sonnet 4) keep the legacy `{type: "enabled", budget_tokens}` +
 * `temperature: 1` shape.
 *
 * `opus-5` is a separate alternation branch from `opus-4-[678]` on purpose:
 * claude-opus-4-5 must NOT match (it is a legacy-shape model), and it doesn't —
 * the pattern is anchored, so 4.5 falls through to the legacy branch.
 */
export function anthropicUsesAdaptiveThinking(model: string): boolean {
  const m = normalizeAnthropicModel(model).toLowerCase();
  // opus-5 and sonnet-5 also cover their 5-5 and 5-6 ids. haiku-5-5 is adaptive-only (a budget or a
  // non-default temperature is a 400); haiku-4-5 keeps the legacy shape.
  return /^claude-(fable-5|mythos-5|opus-5-5|opus-5|opus-4-[678]|sonnet-5|sonnet-4-6|haiku-5-5)/.test(m);
}

/**
 * True for the models that write the note they have for the user between tool
 * calls ("progress update") as a `thinking` block of its own instead of a
 * `text` block: Fable 5 / 5.1 / 5.2, Mythos 5.1 / 5.2, Opus 5.5 / 5.6 and
 * Sonnet 5.5 / 5.6. Every other model writes that note as text. The list is
 * the API's (build-with-claude/thinking/progress-updates, 2026-12-21); a model
 * missing from it only keeps its notes on the reasoning lane, as before.
 * anthropic-client/thinking-display.ts is the one reader.
 */
export function anthropicWritesProgressUpdates(model: string): boolean {
  const m = normalizeAnthropicModel(model).toLowerCase();
  return /^claude-(fable-5|mythos-5-[12]|opus-5-[56]|sonnet-5-[56])/.test(m);
}

/**
 * True for the models that read a replayed thinking block only behind the
 * exact rows it was written after: change any earlier row and every block
 * after it is refused, or left unread without an error (measured 2026-12-21).
 * The list is the API's (build-with-claude/preserved-thinking/prefix-checks,
 * read 2026-12-29): Fable and Mythos 5.1 / 5.2, Opus and Sonnet 5.5 / 5.6,
 * Haiku 5.5.
 */
export function anthropicBindsThinkingToHistory(model: string): boolean {
  const m = normalizeAnthropicModel(model).toLowerCase();
  return /^claude-(?:(?:fable|mythos)-5-[12]|(?:opus|sonnet)-5-[56]|haiku-5-5)(?!\d)/.test(m);
}

export type AnthropicThinkingOffMode = "omit" | "disabled-block" | "always-on";

/**
 * How a request turns thinking OFF for a model — the wire shape behind
 * `disableThinking`. Omission is NOT a universal off-switch: what leaving the
 * `thinking` param out means varies per model family, which is exactly the
 * trap that made the flag a silent no-op on part of the adaptive set.
 *
 * - "omit": omitting `thinking` runs WITHOUT thinking. Legacy
 *   enabled+budget models, plus Opus 4.6 / Sonnet 4.6 (adaptive must be
 *   requested explicitly there, and `{type: "disabled"}` is not a documented
 *   shape for that generation).
 * - "disabled-block": send `thinking: {type: "disabled"}`. Opus 5 and
 *   Sonnet 5 default to adaptive when the param is omitted, so only the
 *   explicit block turns thinking off; Opus 4.7/4.8 document the same block,
 *   and sending it pins the intent instead of leaning on their omission
 *   default. Opus 5 wrinkle: `disabled` is only legal at effort `high` or
 *   below — effort now DOES ride this path (voice runs adaptive at low
 *   effort), so resolveAnthropicEffort below drops an `xhigh`/`max` that would
 *   be paired with a disabled block rather than letting the turn 400.
 * - "always-on": thinking cannot be turned off. Fable 5 / Mythos 5 reject
 *   `{type: "disabled"}` with a 400 AND run adaptive when the param is
 *   omitted — the request layer omits the param and warns so the caller's
 *   latency budget isn't silently spent on reasoning tokens.
 */
export function anthropicThinkingOffMode(model: string): AnthropicThinkingOffMode {
  const m = normalizeAnthropicModel(model).toLowerCase();
  // opus-5-5 is listed here and FIRST on purpose: `^claude-opus-5` also matches
  // `claude-opus-5-5`, so without this line Opus 5.5 would inherit Opus 5's
  // "disabled-block" and put `thinking: {type: "disabled"}` on the wire for a
  // model that rejects it outright.
  // sonnet-5-5 is here for the same reason: `^claude-sonnet-5` below matches it,
  // and Sonnet 5.5 rejects `{type: "disabled"}` with a 400. Its own off-switch,
  // `{type: "between_tools"}`, is not modelled; omitting runs adaptive, so it is
  // always-on here and a caller lowers effort instead. The 5.6 pair rejects
  // every off-switch, `between_tools` included.
  if (/^claude-(fable-5|mythos-5|opus-5-[56]|sonnet-5-[56])/.test(m)) return "always-on";
  if (/^claude-(opus-5|sonnet-5|opus-4-[78]|haiku-5-5)/.test(m)) return "disabled-block";
  return "omit";
}

/** Levels the Messages API accepts on `output_config.effort`. */
export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

const EFFORT_FULL: readonly AnthropicEffort[] = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_NO_XHIGH: readonly AnthropicEffort[] = ["low", "medium", "high", "max"];
const EFFORT_LEGACY: readonly AnthropicEffort[] = ["low", "medium", "high"];
const EFFORT_NONE: readonly AnthropicEffort[] = [];

/**
 * Which `output_config.effort` levels a model accepts — the third axis of the
 * one capability map, alongside anthropicUsesAdaptiveThinking and
 * anthropicThinkingOffMode. Effort rides INSIDE `output_config`, never
 * top-level, and omitting it leaves the model's own default: `high`, except
 * Opus 5.5, Opus 5.6, Sonnet 5.6 and Haiku 5.5, which default to `medium`
 * (Anthropic's effort guide, read 2026-11-12; 5.6 migration guide, 2026-12-21).
 *
 * - Fable 5 / Mythos 5 / Opus 5 / Opus 4.7 / 4.8 / Sonnet 5: all five levels.
 * - Opus 4.6 / Sonnet 4.6: no `xhigh` — that level arrived with Opus 4.7.
 * - Opus 4.5: `low`/`medium`/`high` only.
 * - Everything else (Sonnet 4.5, Haiku 4.5, pre-4.5, unknown ids): the
 *   parameter ERRORS there, so nothing is sendable and the field is omitted.
 *
 * Same anchored-alternation care as the two maps above: `opus-5` is its own
 * branch so `claude-opus-4-5` cannot match it, and `opus-4-[78]` cannot match
 * 4.5 either — 4.5 falls through to its own smaller set.
 */
export function anthropicEffortLevels(model: string): readonly AnthropicEffort[] {
  const m = normalizeAnthropicModel(model).toLowerCase();
  if (/^claude-(fable-5|mythos-5|opus-5-5|opus-5|opus-4-[78]|sonnet-5|haiku-5-5)/.test(m)) return EFFORT_FULL;
  if (/^claude-(opus-4-6|sonnet-4-6)/.test(m)) return EFFORT_NO_XHIGH;
  if (/^claude-opus-4-5/.test(m)) return EFFORT_LEGACY;
  return EFFORT_NONE;
}

/**
 * The effort value a request may actually put on the wire, or `undefined` to
 * omit the field. Two API constraints, both resolved here so no caller has to
 * carry a second model table:
 *
 * 1. Support — a level the model doesn't accept (any level on Sonnet 4.5 /
 *    Haiku 4.5, `xhigh` on the 4.6 generation) is OMITTED rather than sent and
 *    400'd. Omission means the model's own default on models that HAVE an
 *    effort dial (`high`; `medium` on Opus 5.5/5.6, Sonnet 5.6 and Haiku 5.5); on models
 *    without one the field simply has no meaning.
 * 2. Thinking interaction, OPUS 5 ONLY — "`thinking: {type: "disabled"}`
 *    returns 400 when `effort` is `xhigh` or `max`; it is accepted at `high`
 *    or below". This is NOT a family-wide rule: the migration guide is
 *    explicit that "Opus 4.8 accepts that combination", and Sonnet 5 /
 *    Opus 4.7 document `disabled` with no effort qualifier. So the ceiling is
 *    anchored on opus-5 alone, not on the whole disabled-block set — an
 *    over-broad ceiling would silently downgrade effort on three models the
 *    API is perfectly happy with. This also discharges the "revisit if effort
 *    ever rides this path" note left on anthropicThinkingOffMode by F13.
 *
 * Dropping is never silent: the request layer warns once per model+level.
 */
export function resolveAnthropicEffort(
  model: string,
  effort: AnthropicEffort | undefined,
  thinkingDisabled = false,
): AnthropicEffort | undefined {
  if (!effort) return undefined;
  if (!anthropicEffortLevels(model).includes(effort)) return undefined;
  // `(?!-[56])` keeps Opus 5.5 and 5.6 out: the ceiling exists because Opus 5 accepts a
  // disabled block only at effort <= high. On those thinking cannot be disabled
  // at all, so `thinkingDisabled` never reaches the wire and must not silently
  // cost the caller xhigh/max.
  // Haiku 5.5 documents the same rule ("disabled only at high or below").
  const disabledCeiling = /^claude-(opus-5(?!-[56])|haiku-5-5)/.test(normalizeAnthropicModel(model).toLowerCase());
  if (thinkingDisabled && disabledCeiling && (effort === "xhigh" || effort === "max")) return undefined;
  return effort;
}

/** The resolved thinking + effort wire decision for one request. */
export interface AnthropicReasoningPlan {
  /** Value for `output_config.effort`; omit the field when undefined. */
  effort?: AnthropicEffort;
  /** Turn thinking off using this model's off-shape (anthropicThinkingOffMode). */
  thinkingOff: boolean;
  /** A requested effort no lever on this model could express — caller warns. */
  unexpressibleEffort?: AnthropicEffort;
}

/**
 * Resolve a caller's reasoning intent into the shape THIS model accepts.
 *
 * The two knobs are coupled by model capability, so they are decided together
 * in one place. Deciding them separately is exactly how a low-latency voice
 * turn ended up on the legacy `budget_tokens` arm: dropping `disableThinking`
 * without checking what the model could take sent
 * `thinking:{type:"enabled",budget_tokens:3000}` at `max_tokens: 600`, and
 * `budget_tokens` >= `max_tokens` is a 400.
 *
 * `effort: "low"` is a declarative SHORT-PATH request — "don't spend time
 * reasoning before answering" — and each model expresses it with the lever it
 * actually has:
 *
 * - ADAPTIVE models (Claude 5 family, Opus 4.6/4.7/4.8, Sonnet 4.6): adaptive
 *   thinking + `output_config.effort: "low"`. This is the lever the reference
 *   prescribes for a turn that carries TOOLS, because disabling thinking on
 *   Opus 5 can strand a tool call in visible text.
 * - NON-ADAPTIVE models (Opus 4.5, Haiku 4.5, Sonnet 4.5, unknown ids): omit
 *   `thinking` — byte-identical to what `disableThinking: true` produced, and
 *   hazard-free there precisely because those models have no adaptive mode
 *   that could strand a tool call in the first place.
 *
 * The gate is `anthropicUsesAdaptiveThinking` — deliberately the SAME predicate
 * the request layer switches its thinking arm on, NOT "does this model have an
 * effort dial". Those two disagree on exactly one model, Opus 4.5, which owns a
 * `low/medium/high` dial while still taking the legacy enabled+budget_tokens
 * request shape. Keying on the dial let `effort: "low"` skip the thinking-off
 * branch there and land on the legacy arm carrying
 * `thinking:{enabled,budget_tokens:3000}` — a 400 at any `max_tokens` below
 * 3000, silently, since a resolved effort suppressed the warning. That is the
 * same two-predicates-disagreeing root cause this function exists to prevent,
 * so the two predicates are now one. Effort rides ONLY the adaptive arm, where
 * it is the documented depth control; on the legacy arm `budget_tokens` already
 * owns depth and `output_config` has no defined interaction with it.
 *
 * Consequence worth naming: Opus 4.5's dial is real per the reference, and
 * anthropicEffortLevels still reports it truthfully — this function simply
 * declines to use it, because the only request shape this client builds for
 * Opus 4.5 is the legacy one.
 *
 * Only `low` maps onto the thinking-off lever. `medium`+ on a non-adaptive
 * model has no faithful expression, so the field is dropped and the caller
 * warns rather than inventing a behavior change.
 */
export function planAnthropicReasoning(
  model: string,
  opts: { effort?: AnthropicEffort; disableThinking?: boolean },
): AnthropicReasoningPlan {
  const adaptive = anthropicUsesAdaptiveThinking(model);
  const shortPathViaThinkingOff = opts.effort === "low" && !adaptive;
  const thinkingOff = opts.disableThinking === true || shortPathViaThinkingOff;
  const effort = adaptive ? resolveAnthropicEffort(model, opts.effort, thinkingOff) : undefined;
  // Lossy only when the caller asked for an effort that neither lever carried.
  const unexpressible = opts.effort && !effort && !shortPathViaThinkingOff ? opts.effort : undefined;
  return { thinkingOff, ...(effort ? { effort } : {}), ...(unexpressible ? { unexpressibleEffort: unexpressible } : {}) };
}

/**
 * Maximum OUTPUT tokens for a Claude model — the single source of truth for the
 * `max_tokens` request ceiling when a caller doesn't pass an explicit one. The
 * Messages API REQUIRES max_tokens on every request and has no "unlimited"
 * value, so a number is always sent; deriving it from the model's real ceiling
 * (rather than one flat legacy constant) is what stops a large single-turn
 * generation — e.g. an app build that emits a whole HTML file in one write —
 * from silently truncating at `stop_reason: max_tokens` and shipping a partial.
 * The sole consumer (streamViaAPI) always streams, so a large ceiling is safe
 * from the non-streaming HTTP-timeout concern that gates big max_tokens.
 *
 * Every current Claude model streams up to 128K output except Haiku 4.5 (64K).
 * Unknown / pre-4.5 ids fall back to the historical 8192 floor — conservative:
 * never below the old default, and never above a small legacy model's real cap.
 * Keyed off the normalized id so aliases (`claude-opus-5[1m]`, `anthropic/…`)
 * resolve correctly. New models: add the id to the 128K/64K list here — this is
 * the one place the ceiling is defined.
 */
export function anthropicMaxOutputTokens(model: string): number {
  const id = normalizeAnthropicModel(model);
  if (matchesModelRef(id, ["claude-haiku-4-5"])) return 64_000;
  if (
    matchesModelRef(id, [
      "claude-fable-5", "claude-fable-5-1", "claude-fable-5-2", "claude-mythos-5", "claude-mythos-5-1", "claude-mythos-5-2",
      "claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-sonnet-5", "claude-haiku-5-5",
      "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5",
      "claude-sonnet-4-6", "claude-sonnet-4-5",
    ])
  ) {
    return 128_000;
  }
  return 8_192;
}

export function usesAnthropicSubscriptionAuth(token: string): boolean {
  return token === "cli" || token.startsWith("oauth:") || token.includes("sk-ant-oat");
}

export function buildAnthropicRateLimitHint(status: number, token: string): string {
  if (status !== 429 || !usesAnthropicSubscriptionAuth(token)) return "";
  return " Note: Claude subscription auth used inside external tools now requires Extra Usage (per Anthropic guidance, April 2026), and Anthropic cooldowns can also be model-scoped.";
}

export function unwrapAnthropicSubscriptionToken(token: string): string {
  return token.startsWith("oauth:") ? token.slice("oauth:".length) : token;
}

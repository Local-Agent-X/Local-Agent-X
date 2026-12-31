/**
 * Model tier classification.
 *
 * Different models have wildly different tool-use robustness. A 109-tool
 * prompt that GPT-4o and Claude Opus handle cleanly will produce 0 tokens
 * from grok-3-mini, qwen2:7b, or other small models. We classify by tier
 * so the agent pipeline can apply precautions: shrink tool catalogs,
 * tighten loop detection, warn in UI, etc.
 */

import { modelDeclaredGuard, modelProfileTier, type HarnessGuard } from "./local-runtimes/model-profile.js";
import { runtimeParameterCount } from "./local-runtimes/runtime-declared.js";

/** Below 14B: "13B" models run a little over 13 billion. */
const SMALL_LOCAL_PARAMETERS = 14e9;

export type ModelTier = "strong" | "medium" | "weak";

/**
 * Classify a model by name heuristic. When in doubt → medium.
 *
 * Strong: Proven tool-use at 100+ tool catalogs. GPT-5.x, Claude 4.x,
 *         o-series, Gemini 2.5+.
 * Weak:   Small local models, chat-only tiers, known 0-token-on-large-tool-set
 *         models. 7B/8B/13B local. grok-3-mini (not reasoning).
 * Medium: Everything else — Grok 3/4, Gemini 2.0, 32B+ local.
 */
export function classifyModel(model: string): ModelTier {
  // Empty / missing model identifier is a caller bug, not a legitimate
  // input. Silently returning a default tier ("strong" or "medium")
  // would mask the upstream plumbing bug — the agent would run with
  // the wrong iteration budget while nothing in the logs looks off.
  // Throw instead so the bad call site has to fix itself. Same
  // fail-closed posture as the canonical-loop context builder.
  if (!model) {
    throw new Error(
      `[classifyModel] empty/missing model identifier — caller must pass a real model string. ` +
      `Silent defaults would mis-classify the agent tier without surfacing the bug.`
    );
  }
  // A declared profile (config/model-profiles, or a user's own) outranks every
  // name heuristic below: the tier there was measured, the regexes guess from
  // a parameter count in the name.
  const declared = modelProfileTier(model);
  if (declared) return declared;

  const m = model.toLowerCase();

  // The same 1B-13B line as the name rule below, on the size a local runtime
  // reports: an id like hf.co/someone/Llama-3.2-3B-GGUF:Q4_K_M names it nowhere
  // the rule looks.
  const parameters = runtimeParameterCount(model);
  if (parameters !== null && parameters < SMALL_LOCAL_PARAMETERS) return "weak";

  // Weak: small local models + known flaky tiers
  if (/:([1-9]b|1[0-3]b)(\b|-|$)/.test(m)) return "weak";       // 1B–13B local
  if (/\bqwen2?:7b\b/.test(m)) return "weak";
  if (/^grok-3-mini$/.test(m)) return "weak";                    // not the -reasoning variant
  if (/gpt-4o-mini|gpt-3\.5/.test(m)) return "weak";
  if (/gemini-(1|2\.0)-flash/.test(m)) return "weak";
  if (m.includes("haiku") && !currentHaiku(m)) return "weak";    // 3.x haiku, not 4.5 or 5+

  // Strong: flagship tool-use models proven to reason over 100+ tool catalogs.
  // A family's later major versions are strong by number, not by name: listing
  // names left gpt-6.x (the Codex default), gemini-4 and claude-haiku-5 on the
  // medium/weak caps for as long as nobody updated the list (2026-10-26).
  if (atLeastMajor(m, /^gpt-(\d+)(?:\.\d+)?($|-(?!mini))/, 5)) return "strong"; // not -mini
  if (atLeastMajor(m, /claude-(?:opus|sonnet|haiku|fable|mythos)-(\d+)/, 5)) return "strong";
  if (/claude-opus-4|claude-sonnet-4-[6-9]|claude-sonnet-4-1[0-9]|claude-haiku-4-5/.test(m)) return "strong";
  if (/^o[34]($|-|\.)/.test(m)) return "strong";                 // o3/o4 family
  if (/gemini-2\.5/.test(m) || atLeastMajor(m, /gemini-(\d+)/, 3)) return "strong";
  // grok-4 / grok-4-fast — xAI's frontier tier. Earlier comment downgraded
  // it to medium on the theory that tool-use RLHF was thin; in practice the
  // tighter cap was making things worse (silently cut sidebar_clear,
  // model fell back to bash-echo narration). Give it the full catalog;
  // tool_search is in the schema either way for genuine over-50-tool cases.
  if (atLeastMajor(m, /^grok-(\d+)(\b|-|\.|$)/, 4)) return "strong";

  return "medium";
}

/** claude-haiku-4-5 or claude-haiku-<5+>. A 3.x id carries its date where the
 *  version would be (claude-3-5-haiku-20241022), so the major is capped at two digits. */
function currentHaiku(model: string): boolean {
  const v = /haiku-(\d{1,2})(?:-(\d+))?(?:\b|-|$)/.exec(model);
  return !!v && (Number(v[1]) >= 5 || (v[1] === "4" && v[2] === "5"));
}

/** Whether `pattern` matches with a captured major version of at least `min`. */
function atLeastMajor(model: string, pattern: RegExp, min: number): boolean {
  const major = pattern.exec(model)?.[1];
  return major !== undefined && Number(major) >= min;
}

/**
 * Slots the medium cap reserves for tools the USER'S MESSAGE matched
 * (keyword/RAG), over and above the unconditional essentials. This is the
 * whole reason the cap isn't just ESSENTIAL_TOOLS_ORDER.length: without
 * headroom, a medium model gets the same 20 tools no matter what it's asked.
 *
 * Live 2026-07-15 (local qwen3.6:27b, "build me a side scroller"): the cap was
 * a hand-maintained 21 whose comment claimed "19 essentials + 2 intent slots",
 * but the list had since grown to 20 — so the real headroom was 1 slot, and
 * build_app lost it to whichever tool sorted earlier. The model knew build_app
 * existed, couldn't find it in its schema, and improvised bash("build_app …").
 * Nobody was wrong; the constant just drifted from the list it depends on.
 * Deriving it means appending an essential can never silently eat the headroom
 * again — that's the actual bug class, not the missing tool.
 */

/** A vendor's small tier, by a word of its id: claude-haiku-5-5, gpt-5-mini,
 *  gpt-5-nano, gemini-3.1-flash-lite, grok-4-fast. */
const SMALL_TIER_WORDS = new Set(["haiku", "mini", "nano", "flash", "lite", "fast"]);

/**
 * A vendor's full-size hosted model: Claude Opus/Sonnet/Fable/Mythos, GPT-5+
 * and o3/o4, Gemini 3+, Grok 4+. Once a check of its own passed after its last
 * edit, the harness's re-checks of its work stand down for it
 * (turn-loop/finishing-checks.ts). Narrower than classifyModel's "strong",
 * which is about handling a large tool catalog: a local or open-weights model
 * (an id with a runtime's `:` or an `org/` prefix) never qualifies whatever its
 * profile says, and neither does a vendor's small tier, which keeps every
 * check. A provider prefix the vendor's own name (`anthropic/…`) is read past.
 */
export function isFrontierModel(model: string): boolean {
  const m = model.toLowerCase().replace(/^(anthropic|openai|codex|google|gemini|xai)\//, "");
  if (/[:/]/.test(m)) return false;
  if (m.split(/[-_.]/).some((w) => SMALL_TIER_WORDS.has(w))) return false;
  return atLeastMajor(m, /^claude-(?:opus|sonnet|fable|mythos)-(\d+)/, 4)
    || atLeastMajor(m, /^gpt-(\d+)/, 5)
    || /^o[34]($|-)/.test(m)
    || atLeastMajor(m, /^gemini-(\d+)/, 3)
    || atLeastMajor(m, /^grok-(\d+)/, 4);
}

/**
 * Effective tier for the canonical-loop SPIN GUARDS (loop-detection's
 * repeat / discovery / no-progress thresholds) — a different axis from the
 * tool-CATALOG tier. grok-4 reasons fine over a large catalog, so
 * classifyModel keeps it "strong" (shrinking its menu made it worse — see the
 * grok-4 note above), but it's still more prone to re-calling / narrating than
 * the Anthropic/OpenAI frontier, so it benefits from the tighter medium-tier
 * spin thresholds. Tighten the guards without touching the catalog.
 */
export function loopGuardTier(model: string): ModelTier {
  const tier = classifyModel(model);
  if (tier === "strong" && /^grok-4(\b|-|$)/.test(model.toLowerCase())) return "medium";
  return tier;
}

/**
 * Whether a per-model harness guard runs for `model`. These guards push a
 * model into doing what a strong one does unprompted, so on a strong model
 * the push only costs turns. The profile's `guards` entry decides when it
 * declares one (measured per model: a strong model can still over-comply);
 * otherwise the guard is off on the strong tier and on below it. An empty
 * model id keeps the guard on, as it ran before the switch existed.
 */
export function harnessGuardOn(model: string, guard: HarnessGuard): boolean {
  if (!model) return true;
  return modelDeclaredGuard(model, guard) ?? classifyModel(model) !== "strong";
}

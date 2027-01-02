/**
 * Model price table — per 1M tokens (USD). The data half of cost-tracker.ts,
 * kept on its own so build tooling can read (and rewrite) rows without touching
 * billing logic.
 *
 * The app never fetches prices at runtime: the spend cap bills from this table,
 * so a third-party price file must not silently change what a user's cap charges
 * — rates change only through a reviewed commit to this file.
 */

/** `cacheRead` overrides CACHE_READ_MULTIPLIER for a model that repriced reads. */
export interface ModelPricing { input: number; output: number; cacheRead?: number }

// ── Cache pricing ──
// Anthropic prices cached tokens as multipliers on the model's INPUT rate: a
// cache read is ~0.1x, a cache write 1.25x at the default 5-min TTL (2x at 1h).
// Multipliers, not two more columns per row, because the ratio holds for most
// of the lineup — a new model gets correct cache pricing free. The READ rate
// stopped being universal with Opus 5.5 (5%, and 2.5% on the Fable/Mythos 5.1
// tier), so a row may override it via `cacheRead` — kept ON the PRICING row so
// a prefix-resolved alias inherits the right rate, with no second table.
//
// This is why they must be billed at all: aggregateOpUsage already sums
// cacheReadTokens / cacheCreateTokens per op, and trackUsage silently dropped
// both. A real 160-turn chat op read 13.85M cached tokens and was recorded at
// ~$19 instead of ~$27 — a 29% under-report, and structurally blind to the
// one metric that reveals a broken cache breakpoint.
export const CACHE_READ_MULTIPLIER = 0.1;
export const CACHE_WRITE_MULTIPLIER = 1.25;

export const PRICING: Record<string, ModelPricing> = {
  // Anthropic (dated + short aliases)
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.025 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.025 }, // $0.20/MTok cache reads; Claude API reference 2026-11-03
  "claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.025 }, // $0.20/MTok cache reads; platform.claude.com pricing via LiteLLM 2026-11-23
  "claude-mythos-5-1": { input: 10, output: 50, cacheRead: 0.025 },
  "claude-mythos-5": { input: 10, output: 50 }, // platform.claude.com models overview 2026-09-27: reads at the standard 10%
  // Opus 5.6 / Sonnet 5.6: the 5.5 rates, cache reads $0.20 / $0.10 per MTok;
  // Claude API reference 2026-12-21.
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.05 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.05 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.05 },
  // platform.claude.com pricing, read 2026-10-26: Sonnet 5.5 reads at 5% of
  // input ($0.10/MTok), Haiku 5.5 at the standard 10% ($0.01). Haiku 5.5 bills
  // $0.10/$0.50 up to a 100K-token prompt and $0.50/$2.50 beyond; the table has
  // one rate per model, so the common short-prompt tier is the row (same
  // trade-off as GPT-5.6's long-context tier below).
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.05 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-sonnet-5": { input: 2, output: 10 },  // the 2026-08-31 intro rate became the standing rate
  "claude-opus-5": { input: 5, output: 25 },    // drop-in upgrade at Opus 4.8's pricing
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-opus-4-5": { input: 5, output: 25 },
  "claude-opus-4-5-20251101": { input: 5, output: 25 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  "claude-haiku-4-5-20251001": { input: 1, output: 5 },
  // OpenAI / Codex (developers.openai.com/api/docs/pricing, read 2026-09-27).
  // Rows are ordered longest-id-first within a family: resolvePricing
  // prefix-matches in insertion order, so a bare family row must sit after
  // its longer ids or a dated snapshot of those would bill at its rate.
  // gpt-5, gpt-5-mini, gpt-5-nano, gpt-5-pro, o3 and o3-pro shut down
  // 2026-12-11 (developers.openai.com/api/docs/deprecations).
  // GPT-5.6 short-context tier; long-context (>~272k) bills ~2x, not modeled
  // gpt-6-astra: $10 in / $50 out, cached in $1 — exactly the 0.1x
  // CACHE_READ_MULTIPLIER above, so cached tokens price right with no extra
  // column. LIMIT: up to a 272K prompt those are the rates; ABOVE it OpenAI
  // charges 2x input and 1.5x output for the WHOLE request. This table is flat
  // {input, output} per model, so the tier is not modelled and a >272K prompt
  // under-reports — which now matters, because the session/daily spend caps read
  // these numbers, so the cap under-counts on those requests. Do not "fix" this
  // by inflating the base rate — that over-charges the common case; it needs a
  // tiered shape, tracked separately.
  // gpt-6.2 pair and domain variants: developers.openai.com/api/docs/pricing
  // via LiteLLM, read 2026-11-23 (cached in $0.10 / $0.40 / $1).
  // gpt-6.3-astra: its model page, read 2026-12-13: $8 in / $0.40 cached / $40
  // out, unchanged from gpt-6.2-astra (>272K prompts bill $16 / $60, not modelled).
  // gpt-6.3-astra-law: the pricing page via LiteLLM, read 2026-12-21, the same rates.
  "gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.05 },
  "gpt-6.3-astra-law": { input: 8, output: 40, cacheRead: 0.05 },
  "gpt-6.2-astra-law": { input: 8, output: 40, cacheRead: 0.05 },
  "gpt-6.2-astra": { input: 8, output: 40, cacheRead: 0.05 },
  "gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.05 },
  "gpt-6.1-sol": { input: 2, output: 10, cacheRead: 0.05 },
  "gpt-6-astra-law": { input: 10, output: 50 },
  "gpt-6-astra": { input: 10, output: 50 },
  "gpt-6-rosalind": { input: 10, output: 50 },
  "gpt-6-sol": { input: 2, output: 10 },
  "gpt-6-luna": { input: 0.1, output: 0.5 },
  // -healthcare variants: LiteLLM 2026-11-30, the same rates as their base
  // models. Responses API only (LiteLLM mode "responses"), so priced but not
  // offered: the chat adapter cannot drive them, as with the -pro tiers.
  // The 6.3-astra, 6.1-terra and 6-luna ones: LiteLLM 2026-12-21.
  "gpt-6.3-astra-healthcare": { input: 8, output: 40, cacheRead: 0.05 },
  "gpt-6.2-astra-healthcare": { input: 8, output: 40, cacheRead: 0.05 },
  "gpt-6.2-sol-healthcare": { input: 2, output: 10, cacheRead: 0.05 },
  "gpt-6.1-sol-healthcare": { input: 2, output: 10, cacheRead: 0.05 },
  "gpt-6.1-terra-healthcare": { input: 1, output: 5, cacheRead: 0.05 },
  "gpt-6-astra-healthcare": { input: 10, output: 50 },
  "gpt-6-luna-healthcare": { input: 0.1, output: 0.5 },
  // gpt-5.6-sol: $5 / $30 on OpenAI's pricing page, checked 2026-12-07.
  "gpt-5.6-sol": { input: 5, output: 30 },
  "gpt-5.6-terra": { input: 2, output: 12 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2 },
  "gpt-5.6": { input: 5, output: 30 }, // bare alias routes to Sol
  "gpt-5.5-pro": { input: 30, output: 180 },
  "gpt-5.5": { input: 5, output: 30 },
  "gpt-5.4-mini": { input: 0.75, output: 4.50 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25 },
  "gpt-5.4-pro": { input: 30, output: 180 }, // Responses API only; no cached-input rate
  "gpt-5.4": { input: 2.50, output: 15 },
  "gpt-5.2-pro": { input: 21, output: 168 }, // Responses API only; no cached-input rate
  "gpt-5.2": { input: 1.75, output: 14 },
  "gpt-5.1": { input: 1.25, output: 10 },
  "gpt-4o": { input: 2.5, output: 10, cacheRead: 0.5 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.5 },
  "gpt-4.1": { input: 2, output: 8, cacheRead: 0.25 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.25 },
  // xAI (docs.x.ai/docs/models, read 2026-09-27: grok-4.7 / 4.6 / 4.5 $2/$6;
  // grok-4.3 + the 4.20 family $1.25/$2.50, cached $0.20). The undated 4.20
  // ids are LiteLLM-only aliases of the dated rows, priced the same; bare
  // "grok-4.20" sits after its variants for the prefix match.
  // grok-5-beta: docs.grok.com/developers/models/grok-5-beta, read 2026-12-31.
  // Half of list ($2/$6) for as long as the beta runs, with no end date given:
  // recheck when it leaves beta. Cached input $0.10. A prompt of 256k tokens or
  // more bills at double; one rate per row, so this is the short-prompt tier.
  "grok-5-beta": { input: 1, output: 3 },
  "grok-4.7": { input: 2, output: 6, cacheRead: 0.25 }, // flagship per docs.x.ai, 500k ctx
  "grok-4.6": { input: 2, output: 6, cacheRead: 0.25 }, // 500k ctx
  "grok-4.5": { input: 2, output: 6, cacheRead: 0.15 }, // 500k ctx
  "grok-4.3": { input: 1.25, output: 2.5, cacheRead: 0.16 },
  "grok-4.20-0309-reasoning": { input: 1.25, output: 2.5, cacheRead: 0.16 },
  "grok-4.20-0309-non-reasoning": { input: 1.25, output: 2.5, cacheRead: 0.16 },
  "grok-4.20-multi-agent-0309": { input: 1.25, output: 2.5, cacheRead: 0.16 },
  "grok-4.20-reasoning": { input: 1.25, output: 2.5, cacheRead: 0.16 },
  "grok-4.20-non-reasoning": { input: 1.25, output: 2.5, cacheRead: 0.16 },
  "grok-4.20-multi-agent": { input: 1.25, output: 2.5, cacheRead: 0.16 },
  "grok-4.20": { input: 1.25, output: 2.5, cacheRead: 0.16 },
  // Gemini (≤200k context tier — ai.google.dev/gemini-api/docs/pricing, read
  // 2026-09-27). 3.6 / 3.8 Flash doubled on 2027-01-01, when their intro rate
  // ended (the same page, read that day). gemini-3.7-flash routes to 3.8 Flash
  // (Google's deprecations page, same day), so it is billed at 3.8's rates.
  // gemini-4 neon / carbon / hydrogen: aistudio.google.com/docs/pricing via
  // LiteLLM, read 2026-11-23. Carbon and argon doubled on 2026-12-01 ("$4.00
  // starting December 1, 2026"; the same page, read that day). gemini-4-argon
  // shut down 2026-12-15; its calls reroute to carbon, billed at carbon rates.
  // From 2027-01-12 Google bills Gemini 4 cache writes at 1.25x input, which
  // these rows cannot show: see GeminiUsageMetadata (gemini-native-transport.ts).
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.05 },
  "gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.05 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.05 },
  "gemini-3.1-pro-preview": { input: 2, output: 12 },
  "gemini-3.8-flash": { input: 1.5, output: 7.5 },
  "gemini-3.7-flash": { input: 1.5, output: 7.5 },
  "gemini-3.6-flash": { input: 1.5, output: 7.5 },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "gemini-3.5-flash": { input: 1.5, output: 9 },
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.5 },
  "gemini-3-flash-preview": { input: 0.5, output: 3 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
  // Local models (free)
  "llama": { input: 0, output: 0 },
  "mistral": { input: 0, output: 0 },
  "qwen": { input: 0, output: 0 },
  "deepseek": { input: 0, output: 0 },
  "phi": { input: 0, output: 0 },
  "gemma": { input: 0, output: 0 },
};

/** When the rates above were last verified against provider pricing pages.
 *  check:pricing-coverage rechecks every row it can match in LiteLLM's price
 *  file; this date covers the rows it can't, and it warns once they're older
 *  than the staleness window. */
export const PRICES_VERIFIED_AT = "2026-09-27";

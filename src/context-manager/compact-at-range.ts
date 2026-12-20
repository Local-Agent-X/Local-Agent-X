/**
 * The "Compact at" setting's default and accepted range — a leaf, so the
 * settings schema (settings-schema.controls.ts) can validate the field without
 * importing the compaction policy, which reads settings itself.
 */

/** "Compact at" when the user has not set it: 90% of the measured window. */
export const DEFAULT_COMPACT_AT = 90;

/** Above 95 a single tool result could carry a turn past the window before the
 *  next check; below 50 is the churn the setting exists to end. */
export const COMPACT_AT_RANGE = { min: 50, max: 95 } as const;

/** "Compact at" in tokens when the user has not set it: whichever comes first,
 *  this or the percentage above. Every model answers worse as its context
 *  fills, whatever its window (Chroma's "Context Rot" study over 18 models,
 *  2025; NVIDIA's RULER), and a long prompt costs on every call; Claude Code
 *  defaults its own auto-compact window to 400K on 1M models. */
export const DEFAULT_COMPACT_AT_TOKENS = 400_000;

/** The settings page's choices; 0 turns the token line off. */
export const COMPACT_AT_TOKENS_PRESETS = [300_000, 400_000, 500_000] as const;

/** Below 100K a coding turn's own reads would trip it every turn. */
export const COMPACT_AT_TOKENS_RANGE = { min: 100_000, max: 2_000_000 } as const;

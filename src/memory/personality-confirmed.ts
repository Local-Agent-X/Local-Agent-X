/**
 * LLM-confirmed profile dedupe — the durable-save variant of
 * dedupeProfileMarkdown.
 *
 * The sync dedupe applies every contradiction pair the regex sweep flags,
 * which deletes a profile rule on a polarity-regex + token-overlap heuristic.
 * The durable profile-save funnels (end-of-turn write, memory_update_profile,
 * user-field set) route through this variant instead: each flagged pair is
 * vetted by confirmContradictionPair before the losing bullet is deleted.
 *
 *   verdict true  → delete as before (genuine contradiction)
 *   verdict false → keep BOTH bullets (confirmed false pair — THE FIX)
 *   verdict null  → delete as before (LLM unavailable/timeout/disabled —
 *                   fail-open to the regex verdict, the prior behavior)
 *
 * A prohibition is the losing bullet only when it is proven that the user now
 * says exactly the opposite (`overrules`). This LLM is no part of that proof: it
 * sees the two rules, never the user's message. It can only veto, and then
 * both are kept, now and in later passes, and the caller says so. A rule proven
 * that way is not dropped for another prohibition on a null either (proven-rules.ts).
 *
 * `confirm` is an injectable default param (house pattern, see
 * correction-learning.recordCorrectionMaybe) so tests pin verdicts without
 * the network. A confirmer throw counts as null.
 */

import { applyProfileDrops, droppedLine, otherPairs, ruleLines } from "./personality.js";
import { dedupeProfileLines } from "./profile-text.js";
import { provenPairs, settleProven, type RuleOverrules } from "./proven-rules.js";
import type { SettledRule } from "./settled-rules.js";
import { confirmContradictionPair } from "../classifiers/contradiction-confirm.js";
import { classifyJson } from "../classifiers/classify-with-llm.js";
import { createLogger } from "../logger.js";

const logger = createLogger("memory.contradiction");
const compactLogger = createLogger("memory.profile-compact");

export type ConfirmPairFn = (args: { keepText: string; dropText: string }) => Promise<boolean | null>;

export async function dedupeProfileMarkdownConfirmed(
  content: string,
  confirm: ConfirmPairFn = confirmContradictionPair,
  overrules?: RuleOverrules,
  onSettled?: (settled: SettledRule[]) => void,
): Promise<string> {
  const { content: kept, settled } = await settleProfile(content, overrules, confirm);
  onSettled?.(settled);
  return kept;
}

/** dedupeProfileMarkdownConfirmed, with what it decided between rules, for a caller that tells somebody. */
export async function settleProfile(
  content: string,
  overrules?: RuleOverrules,
  confirm: ConfirmPairFn = confirmContradictionPair,
): Promise<{ content: string; settled: SettledRule[] }> {
  if (!content || !content.trim()) return { content, settled: [] };
  const lines = dedupeProfileLines(content);
  const rules = ruleLines(lines);
  const judge = async <P extends { keep: number; drop: number }>(pairs: P[]): Promise<Map<P, boolean | null>> =>
    new Map(await Promise.all(pairs.map(async (p) => [p, await confirm({ keepText: lines[p.keep], dropText: lines[p.drop] }).catch(() => null)] as const)));

  // First the rules the user is proven to say, then every other pair of what is left.
  const proven = provenPairs(rules, overrules);
  const verdictOn = await judge(proven);
  const { drops, settled } = settleProven(proven, (pair) => verdictOn.get(pair) ?? null);
  const pairs = otherPairs(rules, new Set(proven.map(({ drop }) => drop)), new Set(drops.map(({ drop }) => drop)));
  const verdicts = await judge(pairs);
  const confirmed = pairs.filter((p) => {
    if (verdicts.get(p) !== false) return true;
    logger.info(
      `[contradiction] profile: LLM vetoed drop of "${lines[p.drop].trim().slice(0, 80)}" ` +
      `(regex paired it with "${lines[p.keep].trim().slice(0, 80)}", overlap=${p.overlap.toFixed(2)}) — kept both`,
    );
    return false;
  });
  return { content: applyProfileDrops(lines, [...drops, ...confirmed]).join("\n") + "\n", settled: [...settled, ...confirmed.map((p) => droppedLine(lines, p))] };
}

/**
 * Semantic compaction — the LAST resort before a durable profile write is
 * blocked for being over MAX_PROFILE_CHARS. Structural dedupe
 * (dedupeProfileMarkdownConfirmed) already ran and wasn't enough: what's left
 * is genuinely distinct content that has simply accumulated past the budget
 * (a finished project still sitting under "Current Projects", a superseded
 * preference nothing ever retracted).
 *
 * Fails open to the ORIGINAL content — never a truncation we invent — on any
 * of: LLM unavailable/timeout (classifyJson → null), a reply that isn't valid
 * JSON with a string `content` field, or a reply that still doesn't fit the
 * cap. The caller's existing cap-check runs again on whatever this returns,
 * so an unchanged result simply falls through to the same backstop that
 * existed before this function did.
 */
export type CompactProfileFn = (args: { content: string; capChars: number }) => Promise<string | null>;

const COMPACT_SYSTEM_PROMPT = `You maintain a user's durable profile file, which is injected into every future conversation with their AI agent — every byte costs tokens on every future turn, forever, so it must stay small.

The file has grown past its character budget. Rewrite it to fit, by DROPPING content that has gone stale — a project that reads as finished/abandoned, a preference explicitly superseded elsewhere in the file, redundant phrasing of the same fact. Do NOT drop or reword a distinct durable fact you cannot identify as stale — when in doubt, keep it. Never invent new facts. Preserve the existing markdown structure (headings, "- Field: value" bullets) so it keeps parsing the same way.

Reply with ONLY a JSON object: {"content": "<the rewritten file>"}. If you cannot confidently shrink it without losing a fact that's still live, reply {"content": null}.`;

async function compactProfileWithLLM(args: { content: string; capChars: number }): Promise<string | null> {
  const result = await classifyJson<{ content: string | null }>({
    category: "profile-compact",
    role: "routing",
    systemPrompt: COMPACT_SYSTEM_PROMPT,
    userPrompt: `Cap: ${args.capChars} characters. Current length: ${args.content.length}.\n\n${args.content}`,
    envDisableVar: "LAX_LLM_PROFILE_COMPACT",
    maxResponseChars: Math.max(2000, args.capChars + 500),
    validate: (parsed) => {
      const content = (parsed as { content?: unknown } | null)?.content;
      return typeof content === "string" ? { content } : null;
    },
  });
  return result?.content ?? null;
}

export async function compactProfileIfOverCap(
  content: string,
  capChars: number,
  compact: CompactProfileFn = compactProfileWithLLM,
): Promise<string> {
  if (content.length <= capChars) return content;
  let compacted: string | null;
  try {
    compacted = await compact({ content, capChars });
  } catch (e) {
    compactLogger.warn(`compaction call failed: ${(e as Error).message} — leaving profile unchanged`);
    compacted = null;
  }
  if (!compacted || !compacted.trim() || compacted.length > capChars) {
    return content;
  }
  compactLogger.info(`compacted profile from ${content.length} to ${compacted.length} chars (cap ${capChars})`);
  return compacted;
}

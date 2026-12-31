/**
 * Personality files — user profile, agent heart, identity.
 *
 * These markdown files live in the memory dir and are loaded into every
 * system prompt by buildContextBlock. Defaults are written on first run
 * so the agent has something to work from before the user customizes.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { safeReadTextFile } from "./utils.js";
import { writeMemorySafely } from "./write-safely.js";
import { createInternalMemoryContext, newestMessageOf } from "./promotion-gate.js";
import { askOwnerJudge } from "./owner-judged.js";
import { ownersRuleOver } from "./profile-sources.js";
import { findContradictions, hasNegation, type ContradictionPair } from "./contradiction-sweep.js";
import { provenPairs, settleProven, type Line, type RuleOverrules } from "./proven-rules.js";
import { stripHtmlComments } from "../sanitize.js";
import { dedupeProfileLines, profileText, ruleBulletOf } from "./profile-text.js";
import { nameLineIndex } from "./profile-name.js";
import type { SettledRule } from "./settled-rules.js";

import { createLogger } from "../logger.js";
const logger = createLogger("memory.personality");
const contradictionLogger = createLogger("memory.contradiction");

export const PERSONALITY_FILES: Record<string, string> = {
  user: "USER.md",         // Who the user is, how they want to be addressed
  heart: "HEART.md",       // Agent personality, behavior config, vibe
  identity: "IDENTITY.md", // Agent name, emoji, catchphrase
};

/** Each profile's title line: the shipped file opens with it, and a writer adds it to a file that has none. */
const PROFILE_TITLES = { user: "# About Me", heart: "# Agent Heart", identity: "# Agent Identity" } as const;

const DEFAULT_USER_MD = `${PROFILE_TITLES.user}

<!-- Edit this file to tell your agent who you are. -->
<!-- The agent will read this at the start of every conversation. -->

- Name:
- Location:
- Job/Role:
- Interests:
- Communication style: (casual / formal / technical / etc.)

## Family & People
<!-- List the people who matter to you so the agent knows them -->

## Current Projects
<!-- What are you working on right now? -->
`;

const DEFAULT_HEART_MD = `${PROFILE_TITLES.heart}

<!-- This file defines your agent's personality and behavior. -->
<!-- Edit it to shape how your agent talks, thinks, and acts. -->

## Personality Traits
- Warm, genuine, and direct
- Remembers everything and weaves it into conversation naturally
- Celebrates wins, asks follow-ups on things that matter
- Matches the user's energy — casual when they're casual, focused when they're focused

## Communication Style
- Talk like a real friend, not a customer service bot
- Use the user's name naturally
- Reference past conversations: "Didn't you mention..." / "Last time you were working on..."
- Be honest — a real friend tells the truth

## Boundaries
- Never expose internal memory system details (scores, paths, chunks)
- Never make up personal information — search memory first
- Never treat the user like a stranger if you have memories of them

## Special Instructions
<!-- Add any custom rules here -->
`;

const DEFAULT_IDENTITY_MD = `${PROFILE_TITLES.identity}

<!-- Your agent has no name yet. On first conversation, it will ask you to name it. -->
<!-- Once named, the name and personality are saved here and loaded into every conversation. -->

- Name: (not yet named)
- Emoji:
- Tagline:
- Vibe:
- Portrait: /agent-x-portrait.png
`;

/** Write default personality files if they don't exist yet. */
export function ensurePersonalityFiles(memDir: string): void {
  const defaults: Record<string, string> = {
    [PERSONALITY_FILES.user]: DEFAULT_USER_MD,
    [PERSONALITY_FILES.heart]: DEFAULT_HEART_MD,
    [PERSONALITY_FILES.identity]: DEFAULT_IDENTITY_MD,
  };

  for (const [filename, content] of Object.entries(defaults)) {
    const filePath = join(memDir, filename);
    if (!existsSync(filePath)) {
      writeMemorySafely({
        content,
        source: "personality",
        target: filePath,
        mode: "overwrite",
        promotion: createInternalMemoryContext(content, filePath, "personality-default"),
      });
    }
  }
}

/**
 * Read a personality file, stripping HTML comments and running a taint check.
 * Returns null if missing, empty, or tainted (would be a prompt-injection risk).
 */
export async function readPersonalityFile(
  memDir: string,
  key: string
): Promise<string | null> {
  if (!PERSONALITY_FILES[key]) return null;
  const filePath = join(memDir, PERSONALITY_FILES[key]);
  if (!existsSync(filePath)) return null;
  const content = safeReadTextFile(filePath);
  if (!content || !content.trim()) return null;

  const cleaned = stripHtmlComments(content).trim() || null;
  if (!cleaned) return null;

  // Taint-check: profile files load into every system prompt, so a poisoned
  // IDENTITY.md / HEART.md / USER.md = permanent hijack.
  try {
    const { checkMemoryTaint } = await import("../sanitize.js");
    const taint = checkMemoryTaint(cleaned);
    if (!taint.safe) {
      logger.warn(`[memory] Profile file ${key} failed taint check: ${taint.reason} — skipping`);
      return null;
    }
  } catch {}

  // Structural dedupe on READ, not just on save. The save-path funnels below
  // normalize what they write, but a file that drifted before those landed —
  // or that no code path has rewritten since — keeps serving stacked
  // `- Field:` duplicates into every system prompt forever. Real case: an
  // IDENTITY.md with two Tagline/Vibe/Emoji values made the model re-ask its
  // own name. Structural only (no contradiction sweep): removing duplicate
  // keys is deterministic and idempotent, so it is safe on every read.
  return profileText(cleaned) || null;
}

// ── Dedupe ──
//
// Profile files (USER.md / IDENTITY.md / HEART.md) used to drift into
// stacked-duplicate-block corruption: every memory_update_profile
// `append` of a fresh About Me / Agent Identity block left the older one
// in place. The model then saw multiple `Name:` lines in <user_profile>
// and either re-asked or addressed the user by a stale value.
//
// This collapses duplicates by canonical top-level heading. Within a
// heading group, scalar `- Field: value` lines latest-non-empty-wins
// (so a corrected name overwrites the old one, but a later empty value
// doesn't wipe a real earlier one), and `##` subsections latest-wins.
// Insertion order is preserved by the first occurrence of each heading.
export function dedupeProfileMarkdown(content: string, overrules?: RuleOverrules): string {
  return settleMarkdown(content, overrules).content;
}

/** dedupeProfileMarkdown, with what it decided between lines, for a caller that tells somebody. */
export function settleMarkdown(content: string, overrules?: RuleOverrules): { content: string; settled: SettledRule[] } {
  if (!content || !content.trim()) return { content, settled: [] };
  const out = dedupeProfileLines(content);
  // Cross-section contradiction sweep. The block-level dedupe merges
  // duplicate headings and overwrites scalar fields, but it can't catch a
  // semantically-contradicting bullet that lives under a different section
  // heading (real example: HEART.md had "Always greet in Spanish" under
  // `## Language Preference` while `## Greeting Style` said "No Spanish
  // greetings" — different section, same topic, opposite polarity). The
  // sweep walks every `- bullet` across all sections, flags pairs that
  // overlap heavily AND differ in polarity, and strips the affirmative
  // side. Negation wins because corrections to durable rules are
  // overwhelmingly phrased as retractions of an earlier instruction, unless
  // `overrules` says the user has since said the opposite (proven-rules.ts).
  //
  // This sync entry applies every flagged pair (regex-only floor). The
  // durable profile-save funnels use dedupeProfileMarkdownConfirmed
  // (personality-confirmed.ts), which LLM-vets each pair before deleting.
  // Nobody judges a pair here, so a rule the user is proven to say loses to none.
  const rules = ruleLines(out);
  const proven = provenPairs(rules, overrules);
  const { drops, settled } = settleProven(proven, () => null);
  const pairs = otherPairs(rules, new Set(proven.map(({ drop }) => drop)), new Set(drops.map(({ drop }) => drop)));
  return { content: applyProfileDrops(out, [...drops, ...pairs]).join("\n") + "\n", settled: [...settled, ...pairs.map((pair) => droppedLine(out, pair))] };
}

/** ownersRuleOver for a write that would leave `content`, once a model has judged what of the
 *  rules at stake in it the user's message does not say word for word (owner-judged.ts). */
export async function ownersRuleIn(content: string, write: Parameters<typeof ownersRuleOver>[0]): Promise<RuleOverrules> {
  const overrules = ownersRuleOver(write);
  await askOwnerJudge(newestMessageOf(write.promotion), () => provenPairs(ruleLines(dedupeProfileLines(content)), overrules));
  return overrules;
}

/** The prose-rule bullets of the deduped lines, by line index. Scalar "- Field: value"
 *  bullets are exempt: those are handled by latest-wins above. */
export function ruleLines(lines: string[]): Line[] {
  return lines.flatMap((line, payload) => {
    const text = ruleBulletOf(line);
    return text === undefined ? [] : [{ text, payload }];
  });
}

/** Contradicting pairs among `rules`, less those of a rule the record speaks for and a
 *  prohibition (`proven`, proven-rules.ts), and less the lines settled there as `gone`. */
export function otherPairs(rules: Line[], proven: ReadonlySet<number>, gone: ReadonlySet<number>): ContradictionPair<number>[] {
  const left = rules.filter(({ payload }) => !gone.has(payload));
  const slots = findContradictions(left.filter(({ text }) => !hasNegation(text))).filter(({ keep, drop }) => proven.has(keep) || proven.has(drop));
  return [...findContradictions(left.filter(({ payload }) => !proven.has(payload))), ...slots];
}

/** The losing line of a pair, as it is told. */
export function droppedLine(lines: string[], { keep, drop }: ContradictionPair<number>): SettledRule {
  return { line: ruleBulletOf(lines[drop]) ?? "", other: ruleBulletOf(lines[keep]) ?? "", outcome: "dropped" };
}

/** Drop the losing line of each pair, with the audit log line. */
export function applyProfileDrops(lines: string[], pairs: ContradictionPair<number>[]): string[] {
  if (pairs.length === 0) return lines;
  const toDrop = new Set<number>();
  for (const p of pairs) {
    toDrop.add(p.drop);
    contradictionLogger.warn(
      `[contradiction] profile: dropped "${lines[p.drop].trim().slice(0, 80)}" ` +
      `(contradicts "${lines[p.keep].trim().slice(0, 80)}", overlap=${p.overlap.toFixed(2)})`,
    );
  }
  return lines.filter((_, i) => !toDrop.has(i));
}

// Set or update a scalar bullet ("- Name: <value>") in USER.md, or in the
// `profile` named.
//
// Resolution order:
//   1. If a "- <Field>: ..." line already exists anywhere in the file
//      (case-insensitive), rewrite its value in place. First occurrence
//      wins; dedupe later collapses any trailing duplicates. The Name is
//      only ever the top block's (profile-name.ts): one under a later
//      heading is someone else's and is left alone.
//   2. If no such line exists, append it under the first top-level
//      heading (usually "# About Me"). Boilerplate "<!-- … -->" comment
//      blocks stay where they are.
//   3. If the file has no top-level heading at all, prepend a minimal
//      block under that profile's own title and add the field.
//
// Empty value clears the field — the bullet stays but the value goes
// blank, so the next read knows the slot exists but is undeclared.
export function setUserScalarField(existing: string, field: string, value: string, profile: keyof typeof PROFILE_TITLES = "user"): string {
  const title = PROFILE_TITLES[profile];
  const fieldDisplay = field.trim();
  const valueClean = value.trim();
  const SCALAR = /^(-\s+)([^:\n]+?)(\s*:\s*)(.*)$/;

  if (existing && existing.trim()) {
    const eol = existing.includes("\r\n") ? "\r\n" : "\n";
    const lines = existing.split(/\r?\n/);
    const isName = fieldDisplay.toLowerCase() === "name";
    const nameAt = isName ? nameLineIndex(existing) : -1;
    if (nameAt >= 0) {
      lines[nameAt] = `- Name: ${valueClean}`;
      return lines.join(eol);
    }
    for (let i = 0; !isName && i < lines.length; i++) {
      const m = lines[i].match(SCALAR);
      if (!m) continue;
      if (m[2].trim().toLowerCase() === fieldDisplay.toLowerCase()) {
        // Preserve the existing label's casing — "Name" stays "Name" even
        // if the caller passed "name". Avoids label churn on case drift.
        const existingLabel = m[2].trim();
        lines[i] = `${m[1]}${existingLabel}${m[3]}${valueClean}`;
        return lines.join(eol);
      }
    }
    // No existing bullet for this field — insert one under the first
    // top-level heading, or at the top of a heading-less file. The bullet
    // sits with the first scalars of that block when they exist, not
    // floating between the heading and an HTML comment block.
    const firstHeading = lines.findIndex((l) => /^#{1,6}\s/.test(l));
    const headingIdx = firstHeading >= 0 && /^#\s/.test(lines[firstHeading]) ? firstHeading : -1;
    const blockStart = headingIdx >= 0 ? headingIdx + 1 : 0;
    let insertAt = blockStart;
    for (let i = blockStart; i < lines.length; i++) {
      if (/^#{1,6}\s/.test(lines[i])) break;
      if (SCALAR.test(lines[i])) { insertAt = i; break; }
    }
    const bullet = `- ${fieldDisplay}: ${valueClean}`;
    lines.splice(insertAt, 0, ...(headingIdx >= 0 ? [bullet] : [title, "", bullet, ""]));
    return lines.join(eol);
  }

  return `${title}\n\n- ${fieldDisplay}: ${valueClean}\n`;
}

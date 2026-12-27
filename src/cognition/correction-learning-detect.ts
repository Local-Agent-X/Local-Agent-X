/**
 * Correction Learning — pure detection/extraction helpers.
 *
 * NLP-only: the correction pre-gate, contrast/phrase DETECTION_RULES, topic
 * extraction and date formatting. No store I/O and no dependency on the
 * CorrectionLearner class — re-imported by correction-learning.ts.
 */

import { tokenizeBasic } from "../memory/text-utils.js";

// Cheap surface markers that a message might be correcting the agent. This is a
// broad pre-gate; detectCorrection() does the precise extraction via DETECTION_RULES.
// Word-boundary anchored: the old substring test on "no" matched "know", "note",
// "nothing" etc. and fired on nearly every message, forcing a wasted deep-pass
// per turn. Bare "not" only counts in a contrast shape ("not X, Y" / "not X but
// Y") that the rules below can actually extract from.
export const CORRECTION_PREGATE = new RegExp(
  [
    "\\bno\\b", "\\bnope\\b", "\\bnah\\b", "\\bwrong\\b", "\\bincorrect\\b",
    "\\bactually\\b", "\\bnot what\\b", "\\bthat['’]?s not\\b", "\\bthat['’]?s wrong\\b",
    "\\bi meant?\\b", "\\bi (?:already )?(?:said|told you)\\b", "\\byou misunderstood\\b",
    "\\bfix this\\b", "\\byou got it wrong\\b",
    "\\bnot\\s+[^,.!?]{1,80}(?:,|\\bbut\\b)",
  ].join("|"),
  "i",
);

// ── Detection patterns ──────────────────────────────────────

interface DetectionRule {
  pattern: RegExp;
  extract: (match: RegExpMatchArray, userMsg: string, agentMsg: string) => {
    wrongInfo: string;
    correctInfo: string;
    confidence: number;
  } | null;
}

// Hedge openers: "not sure, let us check the logs" is prose, not a correction.
const HEDGE_FRAGMENT = /^(?:sure|certain|really|quite|exactly|necessarily|yet|only|just|ideal|great|good|bad)\b/i;

const FRAGMENT_STOPWORDS = new Set([
  "the", "a", "an", "that", "this", "these", "those", "it", "its", "is", "was",
  "are", "were", "be", "being", "been", "to", "of", "in", "on", "at", "for",
  "with", "and", "or", "but", "not", "you", "your", "i", "we", "they", "what",
  "which", "one", "thing",
]);

/** A letter of a script other than Latin. Common and Inherited are what scripts
 *  share: the ʼ of "Hawaiʼi", an accent. */
const OTHER_SCRIPT_LETTER = /(?![\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}])\p{L}/u;

/** The words of a fragment to look for in the agent's message: its unaccented
 *  Latin stretches, "_" and "-" included, and its words in other scripts. A
 *  single character is no word here: one Han or kana character is found in
 *  almost any message of its script. */
function fragmentWords(fragment: string): string[] {
  const latin = fragment
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}_-]+/u)
    .flatMap(run => run.split(/\P{ASCII}+/u))
    .filter(t => t.length >= 3 && !FRAGMENT_STOPWORDS.has(t));
  const other = tokenizeBasic(fragment).filter(w => OTHER_SCRIPT_LETTER.test(w) && [...w].length >= 2);
  return [...latin, ...other];
}

/**
 * A contrast phrase ("not X, Y" / "not X but Y") only counts as a correction
 * when X refers to something the agent actually said — otherwise the pattern
 * matches ordinary prose ("not sure, let us check the logs") and pollutes the
 * store. Requires at least one substantive token of X to appear in the
 * previous agent message.
 */
function contrastExtract(
  match: RegExpMatchArray,
  agentMsg: string,
): { wrongInfo: string; correctInfo: string; confidence: number } | null {
  const fragment = match[1].replace(/[.!]+$/, "").trim();
  if (HEDGE_FRAGMENT.test(fragment)) return null;
  const agent = agentMsg.toLowerCase();
  if (!agent) return null;
  if (!fragmentWords(fragment).some(w => agent.includes(w))) return null;
  return {
    wrongInfo: fragment,
    correctInfo: match[2].replace(/[.!]+$/, "").trim(),
    confidence: 0.75,
  };
}

export const DETECTION_RULES: DetectionRule[] = [
  // "no, it's X" / "no it's X"
  {
    pattern: /\bno[,.]?\s+it(?:'|')?s\s+(.+)/i,
    extract: (match, _user, agent) => ({
      wrongInfo: agent.slice(0, 200),
      correctInfo: match[1].replace(/[.!]+$/, "").trim(),
      confidence: 0.8,
    }),
  },
  // "not X, Y" / "not X but Y"
  {
    pattern: /\bnot\s+(.+?)[,]\s*(?:but\s+)?(.+)/i,
    extract: (match, _user, agent) => contrastExtract(match, agent),
  },
  // "not X but Y" (without comma)
  {
    pattern: /\bnot\s+(.+?)\s+but\s+(.+)/i,
    extract: (match, _user, agent) => contrastExtract(match, agent),
  },
  // "I told you X" / "I already said X" / "I already told you X"
  {
    pattern: /\bi\s+(?:already\s+)?(?:told\s+you|said)\s+(.+)/i,
    extract: (match, _user, agent) => ({
      wrongInfo: agent.slice(0, 200),
      correctInfo: match[1].replace(/[.!]+$/, "").trim(),
      confidence: 0.85,
    }),
  },
  // "I meant X" / "I mean X"
  {
    pattern: /\bi\s+mean[t]?\s+(.+)/i,
    extract: (match, _user, agent) => ({
      wrongInfo: agent.slice(0, 200),
      correctInfo: match[1].replace(/[.!]+$/, "").trim(),
      confidence: 0.6,
    }),
  },
  // "wrong" / "incorrect" / "that's not right" / "that's wrong"
  {
    pattern: /\b(?:wrong|incorrect|that(?:'|')?s\s+not\s+right|that(?:'|')?s\s+wrong)\b/i,
    extract: (_match, user, agent) => ({
      wrongInfo: agent.slice(0, 200),
      correctInfo: user.replace(/\b(?:wrong|incorrect|that(?:'|')?s\s+not\s+right|that(?:'|')?s\s+wrong)\b/i, "").trim(),
      confidence: 0.5,
    }),
  },
  // "no" at start of message (simple disagreement)
  {
    pattern: /^no[.,!]?\s+(.+)/i,
    extract: (match, _user, agent) => ({
      wrongInfo: agent.slice(0, 200),
      correctInfo: match[1].replace(/[.!]+$/, "").trim(),
      confidence: 0.55,
    }),
  },
];

// ── Helpers ─────────────────────────────────────────────────

/** What a correction was about: its capitalized words and quoted strings. Not
 *  a message's topics (memory/cognitive/proactive): a correction is grouped by
 *  the names in it, and its other words are the mistake itself. */
export function correctionTopics(text: string): string[] {
  const words = text.split(/\s+/);
  const topics: string[] = [];
  for (const w of words) {
    const clean = w.replace(/[^\p{L}\p{M}\p{N}_-]/gu, "");
    if (clean.length > 3 && clean[0] === clean[0].toUpperCase() && clean[0] !== clean[0].toLowerCase()) {
      topics.push(clean.toLowerCase());
    }
  }
  // Also grab quoted strings
  const quoted = text.match(/["'`]([^"'`]+)["'`]/g);
  if (quoted) {
    for (const q of quoted) {
      topics.push(q.replace(/["'`]/g, "").toLowerCase());
    }
  }
  return [...new Set(topics)];
}

export function formatDate(ts: number): string {
  return new Date(ts).toISOString().split("T")[0];
}

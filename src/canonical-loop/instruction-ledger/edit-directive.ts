/**
 * The edit-directive veto — a message that tells the agent to edit is never a
 * whole-workspace write ban. Split from extract.ts; the extractor calls it on
 * both the LLM and the deterministic tier.
 */
import type { CapabilityClass } from "../../tool-registry.js";

// An explicit instruction to change code: an imperative edit verb opening a
// sentence or clause ("Fix the code in x.py", "…, and fix the parser",
// "Output: create report.csv"). A message that says this is, by its own words,
// not a no-edit session.
const EDIT_DIRECTIVE =
  /(?:^|[.!?\n:]\s*|[,;]\s*(?:and\s+|then\s+)?|\b(?:please|now|then|and)\s+)(?:fix|edit|implement|update|modify|change|refactor|rename|add|remove|delete|write|rewrite|create|replace|correct|patch)\b(?!\s+(?:nothing|no\s+changes)\b)/im;

// "read-only" said of named things — "treat the input files as read-only",
// "the fixtures are read-only" — keeps the agent off those things, not off
// every file. Before a noun — "a read-only probe", "the read-only dashboard" —
// it describes the thing the work builds. Neither is a diagnose-only cue. A
// subject that is the work itself ("this", "it", "everything", "this session",
// "a read-only code review", "read-only access") stays one.
const THE_WORK = String.raw`(?:this|it|everything|anything|session|mode|task|request|review|work|chat|turn)\b`;
const WORK_NOUN = String.raw`(?:session|mode|task|request|review|work|chat|turn|pass|look|audit|investigation|analysis|inspection|exploration|access|run|check)s?\b`;
// Words that can follow a bare "read-only" without naming a thing: "read-only
// please", "read-only for now", "read-only, and tell me".
const NOT_A_NOUN = String.raw`(?:please|for|now|until|unless|while|when|and|or|but|so|then|here|today|if|as|from|with|to|on|in|at|by|this|that|it|is|are|was|be|you|i|we|me|ok|okay|thanks|again|only|still|too|yet)\b`;
const READ_ONLY_OF_NAMED_THINGS = new RegExp(
  String.raw`\b(?:treat|keep|leave|mark|consider)\s+(?!${THE_WORK})[^.?!\n]{1,80}?\s+as\s+read[- ]?only\b` +
    String.raw`|\b(?!${THE_WORK})\w+\s+(?:is|are)\s+read[- ]?only\b` +
    String.raw`|\bread[- ]?only[ \t]+(?!(?:[\w-]+[ \t]+){0,2}${WORK_NOUN})(?!${NOT_A_NOUN})[a-z][\w-]*`,
  "gi",
);

/** The message with every "read-only" said of a named thing removed — what is
 *  left is the read-only said of the work itself. Exported for the phrase gate. */
export function withoutReadOnlyOfNamedThings(userMessage: string): string {
  return userMessage.replace(READ_ONLY_OF_NAMED_THINGS, " ");
}

// Diagnose-only cues that stand on their own. Deliberately NOT the generic
// "don't change/edit X" negation: that is exactly the scoped carve-out ("don't
// change the tests") this veto exists to see through.
const DIAGNOSE_ONLY =
  /\bread[- ]?only\b|\b(?:don['’]?t|do\s+not)\s+do\s+anything\b|\b(?:just|only)\s+tell\s+me\s+(?:what|which|where|why|how|if|whether)\b|\b(?:don['’]?t|do\s+not)\s+(?:edit|modify|change|touch|write)\s+(?:any(?:thing)?|a\s+(?:single\s+)?(?:file|line)|files|code)\b(?!\s+else)/i;

/**
 * Drop a `workspace-write` ban when the SAME message tells the agent to edit.
 *
 * The LLM confirm is told this rule ("if the message asks you to edit …, do NOT
 * return workspace-write") but nothing enforced it, and a wrong verdict bricks
 * the task the message asked for. Aider's retry prompt — "The tests are
 * correct, don't try and change them. Fix the code in phone_number.py" — came
 * back as a whole-workspace write ban (2026-09-17): the model diagnosed the fix
 * and every write, edit and edit_lines call was refused. "Don't change the
 * tests, fix the code" is also simply how people ask for a fix.
 *
 * Applied to BOTH tiers. Unlike the partitive veto this needs no attribution:
 * "edit X" and "edit nothing" cannot both hold, so the ban survives only beside
 * an unambiguous diagnose-only cue ("read-only", "just tell me why", "don't
 * edit any files").
 *
 * "Treat the provided calendar files as read-only. Do not modify alice.ics …
 * Output: create /app/meeting_scheduled.ics" came back as a whole-workspace ban
 * on the deterministic tier (the local confirm model was not loaded, so it was
 * skipped): the label colon hid the directive and the read-only said of the
 * inputs read as diagnose-only. The model worked out the answer and its one
 * write was refused (2026-10-24).
 */
export function vetoWriteBanOnEditDirective(prohibitions: readonly CapabilityClass[], userMessage: string): CapabilityClass[] {
  if (!prohibitions.includes("workspace-write")) return [...prohibitions];
  if (!directsAnEdit(userMessage)) return [...prohibitions];
  return prohibitions.filter((c) => c !== "workspace-write");
}

/** Exported for direct tests. */
export function directsAnEdit(userMessage: string): boolean {
  return EDIT_DIRECTIVE.test(userMessage) && !DIAGNOSE_ONLY.test(withoutReadOnlyOfNamedThings(userMessage));
}

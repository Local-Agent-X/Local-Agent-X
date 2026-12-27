/**
 * The mechanical gates on a just-completed chunk, and the shapes every check
 * shares (GateFinding, CheckResult).
 *
 *   - Additive-diff check: spec edits must never weaken a constraint.
 *   - Phase-gate detector: the chunk that closes a phase pauses at its gate.
 *   - The worker's own word that it stopped (gate-done-when.ts).
 *
 * Each returns null (passed) or a GateFinding. runChunkReview (index.ts) takes
 * the strongest: halt > push_back > amend_spec > proceed.
 *
 * None of them reads prose a model wrote. Until 2026-11-26 four more did: a
 * report-shape gate, a launch-readiness wording gate, a test-failures gate
 * over the worker's own NEW_FAILURES line and a "two options" / "your call"
 * phrase gate over its NOTE. Each held or set aside a chunk on how a sentence
 * was put, and a gate that fired stopped the real checks from running at all.
 * What those were for is measured now (the build and tests, the held-out
 * scenarios, the skeptic) or stated in a typed field of the worker's report
 * (agents/report-tools.ts): how to verify what could not be shown here, and a
 * question only the owner can answer.
 */

import { splitWords } from "../../memory/text-utils.js";
import type { ParsedChunk, ParsedPlan } from "../plan-parser.js";

export type ReviewAction = "proceed" | "amend_spec" | "push_back" | "halt";

export interface GateFinding {
  /** Which gate fired. Useful for logs + the user-facing halt message. */
  gate:
    /** The worker's run itself failed: a crash, a timeout, a cancel. */
    | "worker-run"
    /** The model account the build runs on refused the request: out of
     *  credits, or not signed in. No retry or other chunk can pass until the
     *  owner fixes it, so the build stops (loop/model-account.ts). */
    | "model-account"
    | "done-when"
    | "additive-diff"
    | "phase-gate"
    | "spec-gap-judgment"
    | "build-exec"
    | "chunk-scenarios"
    | "chunk-unjudged"
    | "build-refused"
    /** The chunk's work conflicts with what landed, or still holds conflict markers. */
    | "worktree-merge"
    | "skeptic";
  action: ReviewAction;
  /** One-sentence reasoning. Surfaced to the user on halts. */
  reasoning: string;
  /** build-refused: the command this machine stopped, and what stopped it. */
  refused?: { command: string; what: string };
  /** build-exec: the finding is the engine's reading of the page it loaded
   *  (an error on load, nothing drawn), not a command that failed. A build or
   *  test that fails is a fact; what a page should do on load is the spec's to
   *  say, so the build's lead may overrule this one (loop/lead-rounds.ts). */
  pageReading?: true;
}

/**
 * What a check found. Three answers, never two: a check that could not run on
 * this machine did not pass and did not fail, and reading it as either has
 * cost a fix round or hidden a gap every time. `failed` is the only one that
 * goes back to a worker; `not-run` is owed to the owner.
 */
export type CheckResult =
  | { kind: "passed"; note?: string }
  | { kind: "failed"; finding: GateFinding }
  | { kind: "not-run"; why: string };

// Gate 1 (done-when verifier) lives in gate-done-when.ts — the largest single
// gate. Re-exported so callers keep one import.
export { gateDoneWhen } from "./gate-done-when.js";

/**
 * Gate 2: Additive-diff check. The MOST IMPORTANT gate per the design.
 *
 * This is the chunk-6 incident codified: a spec amendment proposed by
 * the review pass (or by the loop in response to a review finding) must
 * never relax a constraint, remove a done-when criterion the chunk
 * didn't meet, or lower a launch-readiness bar.
 *
 * Implementation: classifyDiff parses a unified diff. It walks removal
 * lines; each removal is classified as "replaced-with-stricter-equivalent"
 * (an immediately-adjacent addition reads as a stricter restatement) or
 * "weakened" (no stricter replacement). Any "weakened" → halt.
 *
 * The "stricter equivalent" heuristic is intentionally conservative:
 * unless we see an additive line nearby with strict keywords ("must",
 * "required", "always", "forbidden", "≥", "fails when"), a removal is
 * treated as weakening. False positives on this gate are recoverable
 * (user authorizes); false negatives (silently weakening spec) are not.
 */
export function gateAdditiveDiff(specDiff: string): GateFinding | null {
  if (!specDiff.trim()) return null; // no spec changes → nothing to gate

  const findings = classifyDiff(specDiff);
  if (findings.weakened.length > 0) {
    const sample = findings.weakened[0];
    return {
      gate: "additive-diff",
      action: "halt",
      reasoning:
        `Spec amendment is non-additive: ${findings.weakened.length} removed line(s) appear to weaken constraints. ` +
        `Example removed line: "${truncate(sample, 140)}". ` +
        `Spec amendments must only add new constraints or replace existing ones with stricter versions — never relax.`,
    };
  }
  return null;
}

interface DiffFindings {
  weakened: string[];
  /** Removals that look replaced-with-stricter-equivalent. Recorded but not blocking. */
  stricterReplacements: string[];
  additions: string[];
}

export function classifyDiff(unifiedDiff: string): DiffFindings {
  const lines = unifiedDiff.split(/\r?\n/);
  const weakened: string[] = [];
  const stricterReplacements: string[] = [];
  const additions: string[] = [];

  const strictKeywords = /(must|required|always|never|forbidden|≥|>=|<=|≤|fails when|enforces?|invariant|guarantees?)/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("@@")) continue;
    if (line.startsWith("+") && !line.startsWith("++")) {
      additions.push(line.slice(1));
      continue;
    }
    if (line.startsWith("-") && !line.startsWith("--")) {
      const removed = line.slice(1);
      // Look for an adjacent addition (within 3 lines forward) that reads as a stricter restatement.
      let foundStricter = false;
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
        if (lines[j].startsWith("+") && !lines[j].startsWith("++")) {
          const added = lines[j].slice(1);
          if (strictKeywords.test(added) && !strictKeywords.test(removed)) {
            foundStricter = true;
            break;
          }
          // Or: addition is a near-superset of removal (longer + adds words)
          if (added.length > removed.length * 1.2 && (containsMostWords(added, removed) || keepsEveryWord(added, removed))) {
            foundStricter = true;
            break;
          }
        }
      }
      if (foundStricter) stricterReplacements.push(removed);
      else if (removed.trim().length > 0) weakened.push(removed);
    }
  }
  return { weakened, stricterReplacements, additions };
}

/** Most of the needle's unaccented Latin words are in the haystack. The 70% was
 *  chosen for English and is asked of no other script. */
function containsMostWords(haystack: string, needle: string): boolean {
  const words = needle.toLowerCase().match(/\b\w{3,}\b/g) || [];
  if (words.length === 0) return false;
  const lower = haystack.toLowerCase();
  const present = words.filter(w => lower.includes(w));
  return present.length / words.length >= 0.7;
}

/** A number written with its separators ("10 000", "1.5", "10-20"), or a sign
 *  that carries a limit ("≥", "%"): splitWords cuts the one and drops the other. */
const NUMBER_OR_SIGN = /\p{Nd}+(?:[^\p{L}\p{M}\p{Nd}]\p{Nd}+)*|[\p{Sm}%٪％]/gu;

/**
 * For a removed line with a letter outside ASCII: the added line has every one
 * of its words, as whole words and as many times. No word is too short to
 * count, and none may be lost: "не", "لا" and "न" are the whole requirement. In
 * a script written without spaces a "word" is all that stands between two
 * punctuation marks, so a change inside a Chinese clause is no replacement.
 */
function keepsEveryWord(added: string, removed: string): boolean {
  const kept = plainText(removed);
  if (!/(?!\p{ASCII})\p{L}/u.test(kept)) return false;
  const now = plainText(added);
  return holdsAll(splitWords(now), splitWords(kept))
    && holdsAll(now.match(NUMBER_OR_SIGN) ?? [], kept.match(NUMBER_OR_SIGN) ?? []);
}

/** One spelling per letter, without the parts of an emoji that Unicode calls
 *  marks (its variation selectors, the keycap) or a letter (the ℹ sign). */
function plainText(line: string): string {
  return line.normalize("NFC").replace(/[\uFE00-\uFE0F\u20E3]/g, "").replace(/\u2139/g, " ");
}

/** Every item of `wanted` is in `items`, a repeated one as often. */
function holdsAll(items: readonly string[], wanted: readonly string[]): boolean {
  const left = new Map<string, number>();
  for (const item of items) left.set(item, (left.get(item) ?? 0) + 1);
  return wanted.every(item => {
    const count = left.get(item) ?? 0;
    left.set(item, count - 1);
    return count > 0;
  });
}

/**
 * Gate 3: Phase-gate detector. The just-completed chunk is the last chunk in
 * its phase, and that phase is scored when it ends: halt for its scenarios
 * (the loop scores them itself and goes on when they pass).
 *
 * Which phases are scored: with a "Phase verification gates" section, the
 * ones it names. Without one, every `## Phase` heading whose chunks name a
 * scenario, which is what the /greenfield plan format promises ("the judge
 * scores a phase's scenarios when its last chunk lands"). The engine used to
 * need the section, which that format never mentions, so a plan written from
 * it had no phase scored (Shop Helper, 2026-11-28). The plan's last phase is
 * left to the finish, which judges the whole suite after the last chunk.
 */
export function gatePhaseGate(
  chunk: ParsedChunk,
  plan: ParsedPlan,
  allChunks: ParsedChunk[],
): GateFinding | null {
  // Is this chunk the last in its phase?
  const sameP = allChunks.filter(c => c.phase === chunk.phase);
  if (sameP.length === 0) return null;
  const last = sameP[sameP.length - 1];
  if (last.number !== chunk.number) return null;

  if (!(plan.phaseGatesRawSection ? sectionNamesPhase(plan.phaseGatesRawSection, chunk.phase) : headingPhaseIsScored(chunk, sameP, allChunks))) return null;

  return {
    gate: "phase-gate",
    action: "halt",
    reasoning:
      `Chunk ${chunk.number} closes ${chunk.phase}, whose scenarios are scored when it ends. ` +
      `Drive them manually (browser/staging), score satisfaction, then resume with starting_chunk=${chunk.number + 1}.`,
  };
}

/** The "Phase verification gates" section names this phase by its letter. */
function sectionNamesPhase(section: string, phase: string): boolean {
  const phaseShortLabel = (phase.match(/Phase\s+([A-Z])/i) || [])[1];
  return !!phaseShortLabel && new RegExp(`\\bPhase\\s+${phaseShortLabel}\\b`, "i").test(section);
}

/** A phase under its own heading, naming at least one scenario, with chunks
 *  of the plan still to come after it. */
function headingPhaseIsScored(chunk: ParsedChunk, phaseChunks: ParsedChunk[], allChunks: ParsedChunk[]): boolean {
  if (!chunk.phase.trim() || allChunks[allChunks.length - 1]?.number === chunk.number) return false;
  return phaseChunks.some(c => /\d/.test(c.scenarios || ""));
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}

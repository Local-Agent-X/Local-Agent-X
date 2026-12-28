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

// Gate 2 (additive-diff check) lives in gate-additive-diff.ts.
export { gateAdditiveDiff } from "./gate-additive-diff.js";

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

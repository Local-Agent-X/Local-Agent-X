/**
 * /chunk-review — runs the five gate checks against a just-completed
 * chunk and decides proceed / amend_spec / push_back / halt.
 *
 * Priority order: halt > push_back > amend_spec > proceed. The first
 * gate that fires with a stronger action wins; weaker findings are
 * recorded for the surfaced report but don't override.
 *
 * Inputs are intentionally explicit (parsed report, chunk metadata,
 * full plan, optional spec diff). This keeps the function testable
 * without touching git or the filesystem; its one model call is for an
 * edited spec (gate-additive-diff.ts). The loop (chunk 5)
 * is responsible for git operations and feeds the diff in.
 */

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { sortClaimedRefusals } from "./claimed-refusals.js";
import type { ParsedChunk, ParsedPlan } from "../plan-parser.js";
import { chunkReportOf, renderChunkReport, type ChunkReport } from "./chunk-report.js";
import type { ChunkReportCall } from "../agents/agent-report.js";
import { gateAdditiveDiff, gatePhaseGate, type GateFinding, type ReviewAction } from "./gates.js";
import { specChangeUnjudged } from "./gate-additive-diff.js";
import { gateDoneWhen } from "./gate-done-when.js";
import { gateConflictMarkers } from "./conflict-markers.js";
import type { JudgmentHook } from "./judgment-hook.js";
import { runBuildExecGate, type BuildExecRunner } from "./gate-build-exec.js";
import { BUILD_CHECK, chunkJudgingFinding, owedFromJudging, refusedCommandCheck, type ChunkJudge, type ChunkJudgeInput, type ChunkJudging, type OwedOnChunk } from "./chunk-verdict.js";
import { owedChecks } from "../failure-recovery.js";
import { loosenedCheckFacts } from "../../agency/loosened-checks.js";

export interface ChunkReviewInput {
  /** The chunk we just ran. */
  chunk: ParsedChunk;
  /** All parsed chunks from the plan, in order. Needed for phase-gate detection. */
  allChunks: ParsedChunk[];
  /** The parsed plan (for phase-gates section, launch-readiness table). */
  plan: ParsedPlan;
  /** What the worker reported with `chunk_report`; absent when it made no report. */
  report?: ChunkReportCall;
  /** The files the chunk changed since it started, read from git (git-helpers.ts chunkChangedFiles). */
  changed?: readonly string[];
  /** HEAD before the chunk was built. Absent: what it did to the project's checks is not read. */
  preSha?: string;
  /** The worker's conversation, which shows whether a refusal it reports
   *  happened (claimed-refusals.ts). Absent: its claims are not checked. */
  transcript?: readonly ChatCompletionMessageParam[];
  /**
   * Unified-diff text of any spec/ changes that landed since the chunk's
   * pre-state. Empty string when nothing changed. The loop runs
   * `git diff <pre-sha> -- spec/` and passes the output.
   */
  specDiff?: string;
  /** Why git could not give that diff: the change is then unjudged, not absent. */
  specDiffError?: string;
  /** The spec diffs this chunk's earlier rounds passed (gate-additive-diff.ts). */
  passedSpecDiffs?: Set<string>;
  /** Judge the chunk against its held-out scenarios and a skeptic once the
   *  build-exec gate passes (chunk-judge.ts). Absent → no judging. */
  chunkJudge?: ChunkJudgeRun;
  /** The project the build's ledger is kept in (the base project when the
   *  chunk is built in a worktree): where refusals the lead already owed are read. */
  ledgerDir?: string;
}

/** The judge and what it needs beyond the review's own input. */
export type ChunkJudgeRun = { judge: ChunkJudge } & Omit<ChunkJudgeInput, "chunk" | "claim" | "projectDir" | "signal" | "checkFacts">;

export interface ChunkReviewOutcome {
  action: ReviewAction;
  /** Primary reasoning. Always set — defaults to "All gates passed." for proceed. */
  reasoning: string;
  /** Every gate finding that fired (including weaker ones not overriding). */
  findings: GateFinding[];
  /** Parsed report — surfaced so the loop can route launch-readiness items / log changes. */
  report: ChunkReport;
  /** The project's structure check passed but listed what is nearing a size
   *  cap: carried into the next chunk's context, never a finding. */
  structureNote?: string;
  /** Checks that should have run on the chunk and could not (a build check
   *  that crashed, a project with nothing to build or test, a skeptic that
   *  never answered). The chunk is not held for them, and is not reported as
   *  checked either: when it lands they go on the build's ledger
   *  (failure-recovery.ts recordLanded). */
  owed?: OwedOnChunk[];
  /** The chunk's scenario scores and the skeptic's verdict, when it was judged. */
  judging?: ChunkJudging;
  /** What the chunk did to the project's own checks, read from its diff
   *  (agency/loosened-checks.ts): for whoever reads the review, never a
   *  finding, and no part of the action above. */
  checkFacts?: string[];
  /** Set aside on a question for the owner (the lead's "park"), not on a
   *  finding: a run that resumes it has the question settled, and its worker is
   *  not told to fix it (failure-recovery.ts recordSetAside). */
  parkedOn?: string;
}

const ACTION_RANK: Record<ReviewAction, number> = {
  proceed: 0,
  amend_spec: 1,
  push_back: 2,
  halt: 3,
};

export async function runChunkReview(input: ChunkReviewInput, signal?: AbortSignal): Promise<ChunkReviewOutcome> {
  // A refusal the worker reports counts only when its run shows it
  // (claimed-refusals.ts); without the run, its word stands.
  const claimed = chunkReportOf(input.report, input.changed);
  const { shown, unshown } = input.transcript
    ? sortClaimedRefusals(claimed.machineBlocked, input.transcript)
    : { shown: claimed.machineBlocked, unshown: [] };
  const report = { ...claimed, machineBlocked: shown };

  const findings: GateFinding[] = [];
  const collect = (f: GateFinding | null) => { if (f) findings.push(f); };

  // The only thing the worker's report decides: its own typed word that it
  // stopped (gate-done-when.ts). Whether the tests pass, the done-when is met
  // and the work holds up is measured after this (reviewChunkWork), and a
  // worker that reported nothing goes straight there.
  collect(gateDoneWhen(report, unshown));
  if (input.specDiffError) collect(specChangeUnjudged(input.specDiffError));
  if (input.specDiff) collect(await gateAdditiveDiff(input.specDiff, { signal, passed: input.passedSpecDiffs }));
  collect(gatePhaseGate(input.chunk, input.plan, input.allChunks));

  return verdictFrom(findings, report);
}

/** The strongest finding decides; no findings is a proceed. */
function verdictFrom(findings: GateFinding[], report: ChunkReport): ChunkReviewOutcome {
  if (findings.length === 0) {
    return { action: "proceed", reasoning: "All gates passed.", findings, report };
  }
  let winner = findings[0];
  for (const f of findings) {
    if (ACTION_RANK[f.action] > ACTION_RANK[winner.action]) winner = f;
  }
  return { action: winner.action, reasoning: winner.reasoning, findings, report };
}

/** The outcome is a pause at a phase's verification gate after the chunk was
 *  accepted, not a halt on the chunk's own work: the loop scores the phase
 *  and goes on (serial: run.ts; parallel: loop/phase-gate-pause.ts). */
export function isPhaseGatePause(outcome: Pick<ChunkReviewOutcome, "action" | "findings">): boolean {
  const halts = outcome.findings.filter(f => f.action === "halt");
  return outcome.action === "halt" && halts.length > 0 && halts.every(f => f.gate === "phase-gate");
}

/**
 * Async variant that adds the LLM judgment hook on top of the
 * mechanical gates. The hook fires ONLY when the mechanical verdict is
 * "proceed" — it can elevate to "amend_spec" but never downgrades. This
 * preserves the mechanical-as-floor invariant: halts and push-backs
 * always trump the hook's opinion.
 *
 * When the hook returns a gap, we synthesize a SPEC_GAPS field into the
 * returned report so the loop's amend_spec path picks it up uniformly.
 * The loop doesn't need to know whether the gap came from the agent's
 * report or the hook.
 *
 * `projectDir` is required because the hook reads constitution +
 * CHANGED files from disk. Tests can pass a tmpdir.
 *
 * Before the LLM hook, the build-execution gate runs the project's real
 * build/test command and headless-smokes the built artifact. It is the only
 * gate that OBSERVES behavior instead of trusting the agent's report — a
 * chunk whose worker reports done about a broken build (or a game that
 * renders a blank canvas) is caught here. It fires only when the mechanical verdict is already "proceed"
 * and can only elevate proceed → push_back or halt (never downgrades a real
 * halt/push_back).
 * Injectable so tests stub the runner instead of spawning a build.
 */
export async function runChunkReviewWithJudgment(
  input: ChunkReviewInput & { projectDir: string },
  hook?: JudgmentHook,
  signal?: AbortSignal,
  buildExec: BuildExecRunner = runBuildExecGate,
): Promise<ChunkReviewOutcome> {
  const checkFacts = input.preSha ? await loosenedCheckFacts(input.projectDir, input.preSha) : [];
  const outcome = await reviewAndPause({ ...input, checkFacts }, hook, signal, buildExec);
  return checkFacts.length ? { ...outcome, checkFacts } : outcome;
}

type WorkReviewInput = ChunkReviewInput & { projectDir: string; checkFacts: readonly string[] };

/** The chunk's review, and the pause at a phase's gate once its work is accepted. */
async function reviewAndPause(
  input: WorkReviewInput,
  hook: JudgmentHook | undefined,
  signal: AbortSignal | undefined,
  buildExec: BuildExecRunner,
): Promise<ChunkReviewOutcome> {
  const base = await runChunkReview(input, signal);
  const pause = base.findings.find(f => f.gate === "phase-gate");
  if (!pause) return reviewChunkWork(input, base, hook, signal, buildExec);
  // A chunk that closes a phase is still built, tested and judged like any
  // other; the phase's verification gate is a pause after it is accepted.
  const work = await reviewChunkWork(input, verdictFrom(base.findings.filter(f => f !== pause), base.report), hook, signal, buildExec);
  if (work.action !== "proceed" && work.action !== "amend_spec") return work;
  return { ...work, action: "halt", reasoning: pause.reasoning, findings: [...work.findings, pause] };
}

/** A review that sends the chunk back before its judge ran says so: the build
 *  lead lands that work only with the held-out scenarios owed or the stopping
 *  check overruled (lead-rounds.ts). label-check-sol's chunk 5 landed on the
 *  lead's "accept" after a round the review stopped at STATUS=partial, so no
 *  judge had seen the code it landed (2026-11-25). */
function stoppedBeforeJudge(input: ChunkReviewInput, o: ChunkReviewOutcome): ChunkReviewOutcome {
  if (!input.chunkJudge || o.action !== "push_back") return o;
  const finding: GateFinding = {
    gate: "chunk-unjudged", action: "push_back",
    reasoning: "The held-out scenarios and the skeptic did not run on this work: the review stopped at an earlier check.",
  };
  return { ...o, findings: [...o.findings, finding] };
}

/** The build commands this machine refuses that are already on the owner's list. */
function owedRefusals(ledgerDir: string | undefined): string[] {
  if (!ledgerDir) return [];
  const prefix = refusedCommandCheck("");
  return owedChecks(ledgerDir).filter((o) => o.chunk == null && o.check.startsWith(prefix)).map((o) => o.check.slice(prefix.length));
}

/** The build-exec gate, the chunk judge and the spec-gap hook, over the
 *  mechanical verdict on the chunk's own work. */
async function reviewChunkWork(
  input: WorkReviewInput,
  base: ChunkReviewOutcome,
  hook: JudgmentHook | undefined,
  signal: AbortSignal | undefined,
  buildExec: BuildExecRunner,
): Promise<ChunkReviewOutcome> {
  if (base.action !== "proceed") return stoppedBeforeJudge(input, base);

  // Before anything is built: a file left with conflict markers is not a
  // build failure to puzzle over, it is a merge nobody finished.
  const markers = gateConflictMarkers(input.projectDir, base.report.changed);
  if (markers) return stoppedBeforeJudge(input, { action: markers.action, reasoning: markers.reasoning, findings: [...base.findings, markers], report: base.report });

  // Execution-grounded gate first: a build/test that actually FAILS, or an
  // artifact that loads blank, halts regardless of the LLM hook's opinion.
  let execFinding: GateFinding | null = null;
  let structureNote: string | undefined;
  // What the worker said that nobody can settle in the build goes on the
  // owner's list with the chunk: a question only they can answer, and a
  // command it says this machine refused though the work was finished.
  const owed: OwedOnChunk[] = [
    ...(base.report.ownerQuestion ? [{ check: "owner question", why: `the worker asks the owner: ${base.report.ownerQuestion}` }] : []),
    ...base.report.machineBlocked.map((b) => ({ check: `refused, by the worker's account: ${b.check}`, why: `the worker says this machine refused \`${b.check}\`: ${b.reason}` })),
  ];
  try {
    execFinding = await buildExec({
      projectDir: input.projectDir, signal, owedRefusals: owedRefusals(input.ledgerDir),
      ...(input.ledgerDir ? { timingKey: input.ledgerDir } : {}),
      onStructureNote: (n) => { structureNote = n; },
      onUnverified: (why) => { owed.push({ check: BUILD_CHECK, why }); },
    });
  } catch (e) {
    // Fail open — a gate crash must not wedge the loop — but on the record.
    execFinding = null;
    owed.push({ check: BUILD_CHECK, why: `the build-and-test check crashed, so the chunk's code was not built or tested: ${(e as Error).message}` });
  }
  if (execFinding) {
    return stoppedBeforeJudge(input, {
      action: execFinding.action,
      reasoning: execFinding.reasoning,
      findings: [...base.findings, execFinding],
      report: base.report,
    });
  }
  let passed: ChunkReviewOutcome = { ...base, ...(structureNote ? { structureNote } : {}), ...(owed.length ? { owed } : {}) };

  // The chunk's held-out scenarios and the skeptic. Runs on a build that
  // actually built; a push_back here outranks the spec-gap hook's amend_spec.
  if (input.chunkJudge) {
    const judged = await judgeChunk(input, input.chunkJudge, passed, signal);
    if (judged.action !== "proceed") return judged;
    passed = judged;
  }

  if (!hook) return passed;

  let result;
  try {
    result = await hook({ chunk: input.chunk, report: base.report, projectDir: input.projectDir, signal });
  } catch (e) {
    // Fail open, on the record: a judgment that did not run is a check not done.
    return { ...passed, owed: [...owed, { check: "spec-gap judgment", why: `the spec-gap judgment did not run: ${(e as Error).message}` }] };
  }
  if (!result) return passed;

  const reportWithGap: ChunkReport = { ...base.report, specGaps: result.specGap };
  const finding: GateFinding = {
    gate: "spec-gap-judgment",
    action: "amend_spec",
    reasoning: result.reasoning,
  };
  return {
    ...passed,
    action: "amend_spec",
    reasoning: result.reasoning,
    findings: [...passed.findings, finding],
    report: reportWithGap,
  };
}

/** Keep missing review evidence separate from an observed app failure. */
async function judgeChunk(
  input: WorkReviewInput,
  run: ChunkJudgeRun,
  passed: ChunkReviewOutcome,
  signal?: AbortSignal,
): Promise<ChunkReviewOutcome> {
  const { judge, ...ctx } = run;
  const args = { ...ctx, chunk: input.chunk, allChunks: input.allChunks, claim: renderChunkReport(passed.report), projectDir: input.projectDir, checkFacts: input.checkFacts, signal };
  const collect = async (retryFrom?: ChunkJudging): Promise<ChunkJudging> => {
    try {
      return await judge({ ...args, retryFrom });
    } catch (e) {
      const why = `the chunk judge crashed: ${(e as Error).message}`;
      ctx.onProgress?.(why);
      return retryFrom ?? { scenarios: { status: "not-run", reason: why, scores: [], owed: true }, skeptic: { status: "not-run", finding: why } };
    }
  };
  let judging = await collect();
  const retried = !signal?.aborted && owedFromJudging(judging).length > 0;
  if (retried) {
    ctx.onProgress?.("retrying incomplete review on the same work, without rerunning the builder");
    judging = await collect(judging);
  }
  const finding = chunkJudgingFinding(input.chunk.number, judging);
  const unjudged = owedFromJudging(judging);
  // What the judge still could not do after its retry is owed on the ledger,
  // and the chunk lands unverified (the owner's call, 2026-12-06): an
  // unfinished review is not evidence against the builder's work.
  const result = { ...passed, judging, ...(passed.owed || unjudged.length ? { owed: [...(passed.owed ?? []), ...unjudged] } : {}) };
  if (!finding) return result;
  return { ...result, action: finding.action, reasoning: finding.reasoning, findings: [...passed.findings, finding] };
}

export type { GateFinding, ReviewAction, ChunkReport };
export type { JudgmentHook, JudgmentResult, JudgmentHookInput } from "./judgment-hook.js";

/**
 * Judging one chunk before it counts as green — the /greenfield skill's rule
 * (references/autonomous.md, section 6): a chunk is green when its held-out
 * scenarios pass AND a skeptic shows no break of its contract (skeptic-bar.ts).
 *
 * A stage of the chunk review (chunk-review/index.ts runChunkReviewWithJudgment),
 * run after the mechanical gates and the build-exec gate have passed. Opt-in per
 * run through `LoopOptions.chunkJudge`, like the spec-gap judgment hook; the
 * build tools pass {@link defaultChunkJudge}.
 *
 *   - Scenarios: the chunk's own `Scenarios:` numbers, scored by the one scoring
 *     run (scenario-scorer/phase-gate-runner.ts scoreScenarioFiles, shared with
 *     the phase gate and holdout_judge). A chunk that names none, or a project
 *     with no sealed suite or no launch spec, is not scored, and says so.
 *   - Skeptic: chunk-review/skeptic.ts, run after scoring (both may start
 *     servers in the same tree) and run even when a scenario failed, so one
 *     retry carries both findings.
 *
 * A failing scenario, an app that would not start for scoring, or a BROKEN
 * skeptic is a push_back: the loop's fix rounds (loop/handle-push-back.ts)
 * hand the builder each finding until the chunk is green, a round changes
 * nothing, or the rounds run out. What the builder is told is what the
 * judge saw (score, reasoning, failed criteria), never a scenario's own steps.
 */

import { basename } from "node:path";
import { LAUNCH_SPEC_FILENAME, LAUNCH_SPEC_SHAPE, readLaunchSpec } from "../scenario-scorer/launch-spec.js";
import { scoreScenarioFiles, sealedScenarioFilesDueAt, sealedScenarioFilesFor } from "../scenario-scorer/phase-gate-runner.js";
import { runChunkSkeptic } from "./skeptic.js";
import { isUnjudged } from "../scenario-scorer/types.js";
import { owedFromScenarioJudging, type ChunkJudge, type ChunkJudgeInput, type ScenarioJudging } from "./chunk-verdict.js";

const SCENARIO_SUITE_DEADLINE_MS = 10 * 60_000;

export async function scoreChunkScenarios(input: ChunkJudgeInput): Promise<ScenarioJudging> {
  const project = basename(input.baseProjectDir);
  const prior = input.retryFrom?.scenarios;
  if (prior && !owedFromScenarioJudging(prior).length) return prior;
  const due = input.allChunks
    ? sealedScenarioFilesDueAt(project, input.chunk, input.allChunks)
    : sealedScenarioFilesFor(project, [input.chunk]);
  const completed = new Map(prior?.scores.filter(s => !s.unjudged).map(s => [s.file, s]));
  const files = due.filter(file => !completed.has(basename(file)));
  if (files.length === 0) {
    if (prior) return prior;
    const named = sealedScenarioFilesFor(project, [input.chunk]).length > 0;
    const reason = named
      ? `chunk ${input.chunk.number}'s scenarios are judged when the last chunk that names them lands`
      : `chunk ${input.chunk.number} names no sealed scenario of ${project}`;
    return { status: "not-run", reason, scores: [] };
  }
  // The chunk names scenarios, so by now the judge must be able to start the
  // app: a missing or unusable launch file is the builder's to fix, not a
  // reason to land the chunk unscored (every chunk of label-check was).
  let read = readLaunchSpec(input.projectDir);
  if (read.kind === "absent") read = readLaunchSpec(input.baseProjectDir);
  if (read.kind === "absent") {
    return { status: "error", reason: `${project} has no ${LAUNCH_SPEC_FILENAME}, so the judge cannot start the app. Write it: ${LAUNCH_SPEC_SHAPE}.`, scores: prior?.scores ?? [], ...(prior ? { owed: true } : {}) };
  }
  if (read.kind === "invalid") return { status: "error", reason: read.reason, scores: prior?.scores ?? [], ...(prior ? { owed: true } : {}) };
  const launch = read.spec;

  input.onProgress?.(`scoring ${files.length} scenario(s) for chunk ${input.chunk.number}`);
  const outcome = await scoreScenarioFiles({
    projectDir: input.projectDir, launch, scenarioPaths: files,
    signal: input.signal, workerIndex: input.workerIndex, onProgress: input.onProgress,
  });
  if (outcome.kind === "error" || outcome.kind === "no-spec") {
    // A cancel is not the chunk's fault; anything else (the app would not
    // start, scoring broke) is shown evidence against it.
    if (input.signal?.aborted) return { status: "not-run", reason: "cancelled while scoring", scores: prior?.scores ?? [] };
    // The judge's own trouble starting the app is recorded, not charged to
    // the builder: a fix round spent on a busy port fixes nothing.
    if (outcome.kind === "no-spec" || outcome.harness) return { status: "not-run", reason: `the judge could not score the app (not the app's fault): ${outcome.reason}`, scores: prior?.scores ?? [], owed: true };
    return { status: "error", reason: outcome.reason, scores: prior?.scores ?? [], ...(prior ? { owed: true } : {}) };
  }
  const scores = new Map(prior?.scores.map(s => [s.file, s]));
  for (const r of outcome.reports) {
    const file = basename(r.scenarioPath);
    if (completed.has(file)) continue;
    scores.set(file, { file, score: r.score, passed: r.passed, reasoning: r.reasoning, failedCriteria: r.failedCriteria,
      ...(isUnjudged(r) ? { unjudged: r.abortReason } : {}) });
  }
  const missing = files.map(file => basename(file)).filter(file => !scores.has(file));
  return {
    status: "scored",
    reason: missing.length ? `no report returned for ${missing.join(", ")}` : "",
    scores: due.flatMap(file => scores.get(basename(file)) ?? []),
    ...(missing.length ? { owed: true } : {}),
  };
}

export const defaultChunkJudge: ChunkJudge = async (input) => {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error("scenario review reached its 10-minute deadline")), SCENARIO_SUITE_DEADLINE_MS);
  const deadline = timeout.signal;
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  const scored = await scoreChunkScenarios({ ...input, signal }).finally(() => clearTimeout(timer));
  const scenarios: ScenarioJudging = deadline.aborted && !input.signal?.aborted && scored.status !== "scored"
    ? { status: "not-run", reason: "the scenario review reached its 10-minute deadline", scores: scored.scores, owed: true }
    : scored;
  if (input.signal?.aborted) {
    return { scenarios, skeptic: { status: "not-run", finding: "cancelled before the skeptic ran" } };
  }
  const previousSkeptic = input.retryFrom?.skeptic;
  if (previousSkeptic && previousSkeptic.status !== "not-run") return { scenarios, skeptic: previousSkeptic };
  input.onProgress?.(`skeptic attacking chunk ${input.chunk.number}`);
  const skeptic = await runChunkSkeptic({
    chunk: input.chunk, claim: input.claim, preSha: input.preSha, projectDir: input.projectDir,
    scenarioEvidence: scenarios.status === "scored"
      ? scenarios.scores.map(s => `${s.file}: ${s.unjudged ? "unverified" : `${s.passed ? "passed" : "failed"} (${s.score}/10)`}`).join("\n") || "No verdict."
      : `No scenario verdict for this attempt (${scenarios.status}).`,
    ...(input.earlierFindings?.length ? { earlierFindings: input.earlierFindings } : {}),
    signal: input.signal, parentSessionId: input.parentSessionId, parentOpId: input.parentOpId,
  });
  return { scenarios, skeptic };
};

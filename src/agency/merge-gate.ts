/**
 * The merge gate for a code worker's branch (docs/proposals/harness-worker-kinds.md,
 * owner decision 1): the harness runs the project's tests itself, on the
 * branch with its base merged in, and on the base; the branch merges only
 * when nothing that was not failing on the base fails on the branch, and no
 * test that passed there is gone. Otherwise it is kept, with the reason.
 *
 * The worker's own word that the tests pass is never the check: for an owner
 * who cannot read a diff, a merge the harness did not verify is a merge
 * nobody verified. A project whose tests the gate cannot find or run is kept
 * too, since nothing checked it. That verdict is marked `unchecked` only when
 * the branch cannot be the reason (the base's run, no tests on either side, a
 * run that never started): a check that did not run found nothing wrong with
 * the work either. A branch whose own run gives no results, or that has no
 * tests where its base has them, may have caused that, and is kept as faulted.
 *
 * Both runs are the whole suite, whatever the size of the change. Running
 * only the tests the module graph ties to the changed files (`vitest
 * related`) was tried on LAX (2026-12-12) and left out. A test that reads the
 * source tree from disk (tool-registration-completeness.test.ts walks src/)
 * is tied to the files it reads by no import, so a change can fail a test the
 * graph does not select; and `vitest related` given the changed file as a
 * relative path ran no test and exited 0 there, which reads as a pass.
 *
 * Runs before `mergeWorktree` (worktree-lifecycle.ts), which then lands
 * exactly what was tested: the base merged into the branch here makes its
 * own merge of the base a no-op unless the base moved during the run.
 * Generated files are regenerated in that merge, and conflicted ratchets
 * merged entry by entry (worktree-generated-merge.ts); any other conflict leaves the gate nothing
 * to judge and `mergeWorktree` keeps the branch.
 */
import { isAbsolute, relative } from "node:path";
import { activeWorktrees, commitPendingWork, git } from "./worktree-core.js";
import { harnessGeneratorRun, mergeBaseRegenerating, settledNote } from "./worktree-generated-merge.js";
import { ownsWorktree } from "./worktree-recovery.js";
import { compareRuns, filesHolding, testPlanFor, type RunComparison, type TestPlan } from "./merge-gate-tests.js";
import { baselineRun, runTests, suiteOf, type TestRun } from "./merge-gate-run.js";

/** `unchecked`: kept because the tests could not be run, for a reason the
 *  branch's change cannot have caused. The branch is kept either way; who is
 *  told what differs (merge-review.ts `uncheckedKeepNote`). */
export type MergeGateVerdict =
  | { merge: true; note: string }
  | { merge: false; branch: string; reason: string; unchecked?: true };

const NAMED = 5;

function list(ids: string[]): string {
  const shown = ids.slice(0, NAMED).join("; ");
  return ids.length > NAMED ? `${shown}; and ${ids.length - NAMED} more` : shown;
}

/** What the run covered, said once for a merge and for a kept branch alike. */
function coverage(c: RunComparison, runner: string, base: string): string {
  const parts = [`${c.passed} passed`];
  if (c.alreadyFailing) parts.push(`${c.alreadyFailing} failing here and on ${base} alike`);
  if (c.added) parts.push(`${c.added} new`);
  return `${runner}: ${parts.join(", ")}`;
}

export function verdictOf(c: RunComparison, runner: string, base: string, branch: string): MergeGateVerdict {
  const problems: string[] = [];
  if (c.newlyFailing.length) problems.push(`${c.newlyFailing.length} test(s) not failing on ${base} fail on this branch: ${list(c.newlyFailing)}`);
  if (c.gone.length) problems.push(`${c.gone.length} test(s) that pass on ${base} are gone from this branch: ${list(c.gone)}`);
  if (problems.length) return { merge: false, branch, reason: `${problems.join(". ")} (${coverage(c, runner, base)})` };
  return {
    merge: true,
    note: `Tests run by the harness on the branch with ${base} merged in, ${coverage(c, runner, base)}, none newly failing. ` +
      `Not checked: anything those tests do not cover, such as how the app looks.`,
  };
}

interface Confirmed {
  c: RunComparison;
  /** Failed in the first run, passed in the second: not counted, and named in the report. */
  passedAgain: string[];
  /** The second run was those tests' files alone, not the whole suite. */
  alone: boolean;
  /** Why the second run could not be made; the first run's failures then stand. */
  noSecondRun?: string;
}

/**
 * The tests failing in both runs: a test that fails once and passes again is
 * flaky, and keeping a branch for it would teach the owner to ignore the gate.
 *
 * The second run is the failing tests' own files, alone, where the runner can
 * be given files (the whole suite again where it cannot, or past the files one
 * shell line holds). A whole suite run again puts the same load on the same
 * tests: on LAX's suite 12 tests in 6 files failed in the whole run and passed
 * with their files run alone (2026-12-12), and a third whole run took as long
 * as the first two. A test the branch broke fails alone as well.
 */
async function confirmFailures(first: TestRun & { ok: true }, base: TestRun & { ok: true }, plan: TestPlan, rerun: (files?: string[]) => Promise<TestRun>): Promise<Confirmed> {
  const c = compareRuns(base.results, first.results);
  if (!c.newlyFailing.length) return { c, passedAgain: [], alone: false };
  const files = filesHolding(c.newlyFailing, plan);
  const again = await rerun(files ?? undefined);
  if (!again.ok) return { c, passedAgain: [], alone: false, noSecondRun: again.why };
  const passedAgain = c.newlyFailing.filter((id) => again.results.get(id) === "passed");
  return { c: { ...c, newlyFailing: c.newlyFailing.filter((id) => !passedAgain.includes(id)) }, passedAgain, alone: !!files };
}

/** How long each run took, for the report: the gate's cost is the owner's to see. */
function runTimes(base: TestRun & { ok: true }, branch: TestRun & { ok: true }, baseBranch: string): string {
  const minutes = (ms: number) => (ms < 60_000 ? "under a minute" : `${Math.round(ms / 60_000)} min`);
  const baseTook = base.ms === undefined ? "kept from an earlier run" : minutes(base.ms);
  return ` The whole suite ran on ${baseBranch} (${baseTook}) and on the branch (${minutes(branch.ms ?? 0)}).`;
}

/**
 * Decide whether the worker's branch merges. Null when the gate has nothing
 * to judge and `mergeWorktree` decides as before: no worktree, a run that
 * moved to a branch of its own, no change, or a conflict with the base (which
 * `mergeWorktree` reports, keeping the branch).
 */
export async function gateCodeMerge(agentId: string, workRoot: string | null, opId: string, signal?: AbortSignal): Promise<MergeGateVerdict | null> {
  const wt = activeWorktrees.get(agentId);
  if (!wt || !ownsWorktree(wt)) return null;
  if (git(["rev-parse", "--abbrev-ref", "HEAD"], wt.path) !== wt.branch) return null;
  commitPendingWork(agentId, wt.path);
  const baseSha = git(["rev-parse", wt.baseBranch], wt.repoRoot);
  if (!git(["diff", "--name-only", `${baseSha}...HEAD`], wt.path)) return null;
  // Generated files regenerated, ratchets merged entry by entry, so the
  // tests run on what will land (worktree-generated-merge.ts).
  const merged = await mergeBaseRegenerating(wt.path, baseSha, harnessGeneratorRun(opId, signal));
  if (!merged.ok) return null;
  const rel = workRoot ? relative(wt.path, workRoot) : "";
  const projectRel = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : "";
  const projectDir = projectRel ? workRoot! : wt.path;
  // `unchecked` only where the branch cannot be why there is no result: the
  // base's own run, a project with no tests on either side, a run that never
  // started. Where the branch's change may be the cause, it counts against it.
  const unchecked = (reason: string): MergeGateVerdict => ({ merge: false, branch: wt.branch, reason, unchecked: true });
  const faulted = (reason: string): MergeGateVerdict => ({ merge: false, branch: wt.branch, reason });
  const plan = testPlanFor(projectDir);
  // One after the other: two suites at once share ports and temp folders,
  // and a collision would read as a failure the branch did not cause. The
  // same holds across workers' gates (merge-gate-run.ts runs one at a time).
  const suite = suiteOf(wt.repoRoot, projectRel);
  const base = await baselineRun(wt.repoRoot, baseSha, projectRel, opId, signal);
  if (!base.ok) return unchecked(`the tests could not be run on ${wt.baseBranch} to compare against: ${base.why}`);
  if (!plan) {
    const none = `no tests found in ${projectRel || "the repository root"} (looked for vitest, jest, an npm test script, pytest, go and cargo tests)`;
    // The base has none either: nothing to check with. The base has them:
    // the branch took away what runs them, and every test with it.
    return base.runner === null ? unchecked(`${none}, so nothing checked the change`) : faulted(`${wt.baseBranch} has ${base.runner} tests and this branch has none the harness can run: ${none}`);
  }
  const branch = await runTests(plan, projectDir, suite, opId, signal);
  if (!branch.ok) {
    // A run that started and gave no results (a broken config, a crash, a
    // hang into the limit) may be the branch's own doing, and nothing here
    // can show it is not: reporting it as "nothing found wrong" would let a
    // branch that breaks its test run read as a finished one.
    return branch.notStarted
      ? unchecked(`the tests could not be run on the branch: ${branch.why}`)
      : faulted(`the tests could not be run on the branch, which its own change may have caused: ${branch.why}`);
  }
  const confirmed = await confirmFailures(branch, base, plan, (files) => runTests(plan, projectDir, suite, opId, signal, files));
  const verdict = verdictOf(confirmed.c, plan.runner, wt.baseBranch, wt.branch);
  if (!verdict.merge) {
    // The first run's failures stand: a test did fail, so this is not "unchecked".
    const unconfirmed = confirmed.noSecondRun ? ` The second run that tells a real failure from a flaky one could not be made: ${confirmed.noSecondRun}.` : "";
    return { ...verdict, reason: verdict.reason + unconfirmed };
  }
  const flaky = confirmed.passedAgain.length
    ? ` ${confirmed.passedAgain.length} test(s) failed in the whole run and passed when ${confirmed.alone ? "their files were run alone" : "the suite was run again"}, so they are not counted: ${list(confirmed.passedAgain)}.`
    : "";
  const settled = settledNote(merged.regenerated, merged.ratchets ?? [], wt.baseBranch);
  return { merge: true, note: `${settled ? `${settled} ` : ""}${verdict.note}${flaky}${runTimes(base, branch, wt.baseBranch)}` };
}

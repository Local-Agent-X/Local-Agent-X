/**
 * The merge gate for a code worker's branch (docs/proposals/harness-worker-kinds.md,
 * owner decision 1): the harness runs the project's tests itself, on the
 * branch with its base merged in, and on the base; the branch merges only
 * when nothing that was not failing on the base fails on the branch, and no
 * test that passed there is gone or skipped. Otherwise it is kept, with the
 * reason.
 *
 * The worker's own word that the tests pass is never the check: for an owner
 * who cannot read a diff, a merge the harness did not verify is a merge
 * nobody verified. A project whose tests the gate cannot find or run is kept
 * too, since nothing checked it. One exception, the owner's (2026-12-22): a
 * project with no tests on the branch or on its base (`noTests`) has nothing
 * a test run could compare, and its branch merges when the review passed it
 * (merge-review.ts `checkCodeMerge`). The gate still only says what it found.
 *
 * A kept branch is one of two things, and which one follows a single rule
 * (merge-gate-attribute.ts): the branch is blamed only for a difference it
 * caused, and it never merges with a difference nobody could attribute.
 * Blamed (a failed run): a test it fails alone too, a test it removed or
 * skips, tests it has none of where its base has them, a run of its own that
 * gives no results where its base's gives some. Kept `unchecked` (a finished
 * run, unmerged): the base could not be set up or run, there are no tests on
 * either side (none found, or a runner that gives no results on the base
 * either), the run never started or was stopped, or a difference is left that
 * the control runs could not put on either side.
 *
 * The branch runs the whole suite, whatever the size of the change. Running
 * only the tests the module graph ties to the changed files (`vitest
 * related`) was tried on LAX (2026-12-12) and left out. A test that reads the
 * source tree from disk (tool-registration-completeness.test.ts walks src/)
 * is tied to the files it reads by no import, so a change can fail a test the
 * graph does not select; and `vitest related` given the changed file as a
 * relative path ran no test and exited 0 there, which reads as a pass.
 *
 * The base runs after it, and only the files where the branch's results can
 * differ from the base's (merge-gate-scope.ts): a branch on which every test
 * passed and none is missing needs no run of the base at all.
 *
 * Runs before `mergeWorktree` (worktree-lifecycle.ts), which then lands
 * exactly what was tested: the base merged into the branch here makes its
 * own merge of the base a no-op unless the base moved during the run.
 * Generated files are regenerated in that merge, and conflicted ratchets
 * merged entry by entry (worktree-generated-merge.ts); any other conflict leaves the gate nothing
 * to judge and `mergeWorktree` keeps the branch.
 */
import { isAbsolute, relative } from "node:path";
import { activeWorktrees, commitPendingWork, gitAsync } from "./worktree-core.js";
import { harnessGeneratorRun, mergeBaseRegenerating, settledNote } from "./worktree-generated-merge.js";
import { ownsWorktree } from "./worktree-recovery.js";
import { scopedBaseView, testPlanFor, type RunComparison } from "./merge-gate-tests.js";
import { attribute, list, type Evidence } from "./merge-gate-attribute.js";
import { baselineRun, baseSecondLook, loadFailuresSeen, readyToRun, runFilesAlone, runWholeSuite, suiteOf, type BaseRun } from "./merge-gate-run.js";
import { baseScope, knownTests, noteKnownTests } from "./merge-gate-scope.js";

/** `unchecked`: kept for a reason the branch's change is not shown to have
 *  caused. The branch is kept either way; who is told what differs
 *  (merge-review.ts `uncheckedKeepNote`). `noTests`: unchecked because no
 *  test gives a result on the branch or on its base. */
export type MergeGateVerdict =
  | { merge: true; note: string }
  | { merge: false; branch: string; reason: string; unchecked?: true; noTests?: true };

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
  if (c.skipped.length) problems.push(`${c.skipped.length} test(s) that pass on ${base} are skipped on this branch, so nothing says they still pass: ${list(c.skipped)}`);
  if (problems.length) return { merge: false, branch, reason: `${problems.join(". ")} (${coverage(c, runner, base)})` };
  return {
    merge: true,
    note: `Tests run by the harness on the branch with ${base} merged in, ${coverage(c, runner, base)}, none newly failing. ` +
      `Not checked: anything those tests do not cover, such as how the app looks.`,
  };
}

/** What ran and how long it took, for the report: the gate's cost is the
 *  owner's to see. `scope`: the base's files run (null: its whole suite). */
function runTimes(baseMs: number | undefined, branchMs: number | undefined, baseBranch: string, scope: string[] | null): string {
  const minutes = (ms: number) => (ms < 60_000 ? "under a minute" : `${Math.round(ms / 60_000)} min`);
  const branchRan = `The whole suite ran on the branch (${minutes(branchMs ?? 0)})`;
  if (scope?.length === 0) return ` ${branchRan}; every test passed there and none of ${baseBranch}'s is missing, so ${baseBranch} needed no run.`;
  const baseTook = baseMs === undefined ? "kept from an earlier run" : minutes(baseMs);
  const what = scope ? `the ${scope.length} test file(s) where the two could differ` : "the whole suite";
  return ` ${branchRan}, and ${what} on ${baseBranch} (${baseTook}).`;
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
  if (await gitAsync(["rev-parse", "--abbrev-ref", "HEAD"], wt.path) !== wt.branch) return null;
  await commitPendingWork(agentId, wt.path);
  const baseSha = await gitAsync(["rev-parse", wt.baseBranch], wt.repoRoot);
  if (!await gitAsync(["diff", "--name-only", `${baseSha}...HEAD`], wt.path)) return null;
  // Generated files regenerated, ratchets merged entry by entry, so the
  // tests run on what will land (worktree-generated-merge.ts).
  const merged = await mergeBaseRegenerating(wt.path, baseSha, harnessGeneratorRun(opId, signal));
  if (!merged.ok) return null;
  const rel = workRoot ? relative(wt.path, workRoot) : "";
  const projectRel = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : "";
  const projectDir = projectRel ? workRoot! : wt.path;
  const unchecked = (reason: string): MergeGateVerdict => ({ merge: false, branch: wt.branch, reason, unchecked: true });
  const faulted = (reason: string): MergeGateVerdict => ({ merge: false, branch: wt.branch, reason });
  const noTests = (reason: string): MergeGateVerdict => ({ merge: false, branch: wt.branch, reason: `${reason}, so nothing checked the change`, unchecked: true, noTests: true });
  const plan = testPlanFor(projectDir);
  // One after the other: two suites at once share ports and temp folders,
  // and a collision would read as a failure the branch did not cause. The
  // same holds across workers' gates (merge-gate-run.ts runs one at a time).
  const suite = suiteOf(wt.repoRoot, projectRel);
  const notOnBase = (why: string) => unchecked(`the tests could not be run on ${wt.baseBranch} to compare against: ${why}`);
  if (!plan) {
    // Whether the base has tests: its checkout is looked at, and nothing run.
    const base = await baselineRun(wt.repoRoot, baseSha, projectRel, [], opId, signal);
    if (!base.ok) return notOnBase(base.why);
    const none = `no tests found in ${projectRel || "the repository root"} (looked for vitest, jest, an npm test script, pytest, go and cargo tests)`;
    // The base has none either: nothing to check with. The base has them:
    // the branch took away what runs them, and every test with it.
    return base.runner === null ? noTests(none) : faulted(`${wt.baseBranch} has ${base.runner} tests and this branch has none the harness can run: ${none}`);
  }
  // The worker's install may not have finished, or not be its lockfile's any
  // more: tests run on that fail for it, whatever the change was.
  const ready = await readyToRun(projectDir, opId, signal);
  if (!ready.ok) {
    const own = ready.outside ? "" : await gitAsync(["diff", "--name-only", `${baseSha}...HEAD`, "--", "package.json", "package-lock.json"], projectDir);
    return own
      ? faulted(`this branch's dependencies could not be installed after its change to ${own.split("\n").join(" and ")}: ${ready.why}`)
      : unchecked(`this branch's dependencies could not be installed, though it changed neither package.json nor the lockfile: ${ready.why}`);
  }
  const branch = await runWholeSuite(plan, projectDir, suite, opId, signal);
  if (!branch.ok) {
    // A run that started and gave no results (a broken config, a crash, a
    // hang into the limit the base's own run set) may be the branch's own
    // doing, and nothing here can show it is not: reporting it as "nothing
    // found wrong" would let a branch that breaks its test run read as a
    // finished one. A run that never started, or that was stopped, is not.
    if (branch.outside) return unchecked(`the tests could not be run on the branch: ${branch.why}`);
    // No results is the branch's doing only where its base gives some: a
    // project with a runner installed and no test written yet gives none on
    // either side, and every worker on it was reported failed for that
    // (2026-12-22). The base's whole run says which; a run cut off at the
    // limit is judged without it, since the base's own run set that limit.
    const base = branch.noReport ? await baselineRun(wt.repoRoot, baseSha, projectRel, null, opId, signal) : null;
    if (base && (base.ok ? base.runner === null : base.noReport)) return noTests(`${plan.runner} gave no test results on this branch or on ${wt.baseBranch}`);
    if (base && !base.ok) return notOnBase(base.why);
    return faulted(`the tests could not be run on the branch, which its own change may have caused: ${branch.why}`);
  }
  const changed = (await gitAsync(["diff", "--relative", "--name-only", `${baseSha}...HEAD`], projectDir)).split("\n").filter(Boolean);
  const scope = baseScope(branch.results, knownTests(suite), changed, !!plan.only);
  const base: BaseRun = scope?.length === 0
    ? { ok: true, runner: plan.runner, ...scopedBaseView([], new Map()) }
    : await baselineRun(wt.repoRoot, baseSha, projectRel, scope, opId, signal);
  if (!base.ok) return notOnBase(base.why);
  const evidence: Evidence = {
    canRunFiles: !!plan.only,
    branchAgain: (files) => (files ? runFilesAlone(plan, projectDir, suite, opId, signal, files) : runWholeSuite(plan, projectDir, suite, opId, signal)),
    baseAgain: (files) => baseSecondLook(wt.repoRoot, baseSha, projectRel, files, opId, signal),
    seenUnderLoad: loadFailuresSeen(suite),
  };
  const found = await attribute(base, branch.results, wt.baseBranch, evidence);
  const verdict = verdictOf(found.c, plan.runner, wt.baseBranch, wt.branch);
  if (!verdict.merge) {
    // The first run's failures stand: a test did fail, so this is not "unchecked".
    const unconfirmed = found.noSecondRun ? ` The second run that tells a real failure from a flaky one could not be made: ${found.noSecondRun}.` : "";
    const open = found.unattributed.length ? ` Not settled either way: ${found.unattributed.join(" ")}` : "";
    return { ...verdict, reason: verdict.reason + unconfirmed + open };
  }
  // Nothing is the branch's doing, and something differs that nobody could
  // attribute: not merged, and not held against the work.
  if (found.unattributed.length) return unchecked(`${found.unattributed.join(" ")} Nothing else differs from ${wt.baseBranch} (${coverage(found.c, plan.runner, wt.baseBranch)}).`);
  const excused = found.excused.length ? ` ${found.excused.join(" ")}` : "";
  const settled = settledNote(merged.regenerated, merged.ratchets ?? [], wt.baseBranch);
  // What merges is the base the next branch is cut from: its tests are the suite's known ones.
  noteKnownTests(suite, branch.results);
  return { merge: true, note: `${settled ? `${settled} ` : ""}${verdict.note}${excused}${runTimes(base.ms, branch.ms, wt.baseBranch, scope)}` };
}

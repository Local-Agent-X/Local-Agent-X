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
 * too, since nothing checked it.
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
import { compareRuns, testPlanFor, type RunComparison } from "./merge-gate-tests.js";
import { baselineRun, runTests, type TestRun } from "./merge-gate-run.js";

export type MergeGateVerdict =
  | { merge: true; note: string }
  | { merge: false; branch: string; reason: string };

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

/** The tests failing in both runs: a test that fails once and passes again
 *  is flaky, and keeping a branch for it would teach the owner to ignore the gate. */
async function confirmFailures(first: TestRun & { ok: true }, rerun: () => Promise<TestRun>, base: TestRun & { ok: true }): Promise<RunComparison> {
  const c = compareRuns(base.results, first.results);
  if (!c.newlyFailing.length) return c;
  const again = await rerun();
  if (!again.ok) return c;
  const confirmed = c.newlyFailing.filter((id) => again.results.get(id) !== "passed");
  return { ...c, newlyFailing: confirmed };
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
  const kept = (reason: string): MergeGateVerdict => ({ merge: false, branch: wt.branch, reason });
  const plan = testPlanFor(projectDir);
  if (!plan) return kept(`no tests found in ${projectRel || "the repository root"} (looked for vitest, jest, an npm test script, pytest, go and cargo tests), so nothing checked the change`);
  // One after the other: two suites at once share ports and temp folders,
  // and a collision would read as a failure the branch did not cause.
  const base = await baselineRun(wt.repoRoot, baseSha, projectRel, opId, signal);
  if (!base.ok) return kept(`the tests could not be run on ${wt.baseBranch} to compare against: ${base.why}`);
  const branch = await runTests(plan, projectDir, opId, signal);
  if (!branch.ok) return kept(`the tests could not be run on the branch: ${branch.why}`);
  const c = await confirmFailures(branch, () => runTests(plan, projectDir, opId, signal), base);
  const verdict = verdictOf(c, plan.runner, wt.baseBranch, wt.branch);
  const settled = settledNote(merged.regenerated, merged.ratchets ?? [], wt.baseBranch);
  return verdict.merge && settled ? { merge: true, note: `${settled} ${verdict.note}` } : verdict;
}

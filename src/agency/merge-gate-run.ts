/**
 * Running a project's tests for the merge gate: on the worker's branch, and on
 * the base it would merge into, in a checkout of that base the harness makes
 * for itself (the owner's own checkout is never touched, and may hold edits).
 *
 * Every command goes through the harness seam (kill switch, audit record, the
 * shell cage). A base's results are kept per commit: four workers cut from one
 * base run its tests once.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { git, logger, WORKTREE_BASE, worktreeRemoveArgs } from "./worktree-core.js";
import { installLockfileDependencies } from "./worktree-deps.js";
import { testPlanFor, wholeRunResults, type TestOutcome, type TestPlan, type TestResults } from "./merge-gate-tests.js";

/** One run of a suite. Generous: a real project's suite takes minutes, and a
 *  run cut off is a kept branch, never a merge. */
const TEST_RUN_TIMEOUT_MS = 30 * 60_000;

export type TestRun = { ok: true; runner: string | null; results: TestResults } | { ok: false; why: string };

function tail(text: string): string {
  return text.trim().split("\n").filter(Boolean).slice(-3).join(" / ").slice(0, 300) || "no output";
}

/** Run `plan` in `projectDir` and read one result per test. */
export async function runTests(plan: TestPlan, projectDir: string, opId: string, signal?: AbortSignal): Promise<TestRun> {
  const scratch = mkdtempSync(join(tmpdir(), "lax-merge-gate-"));
  const reportFile = join(scratch, "report").replace(/\\/g, "/");
  try {
    const { executeHarnessCommand } = await import("../tool-execution/harness-exec.js");
    const r = await executeHarnessCommand({ command: plan.command(reportFile), cwd: projectDir, timeoutMs: TEST_RUN_TIMEOUT_MS, purpose: "merge-gate", opId, signal });
    if (r.status === "blocked") return { ok: false, why: `shell access is off: ${r.output}` };
    if (r.status === "timeout") return { ok: false, why: `${plan.runner} did not finish in ${TEST_RUN_TIMEOUT_MS / 60_000} minutes` };
    if (!plan.perTest) return { ok: true, runner: plan.runner, results: wholeRunResults(plan.runner, r.ok) };
    let report = "";
    try { report = readFileSync(reportFile, "utf-8"); } catch { /* the runner wrote none */ }
    let results: TestResults;
    try { results = plan.parse(report, projectDir); } catch { results = new Map(); }
    if (results.size === 0) return { ok: false, why: `${plan.runner} reported no tests (${tail(report || r.output)})` };
    // A run that exits non-zero with every test passed broke somewhere the
    // tests do not name (an unhandled error, a failed setup): that counts.
    if (!r.ok && ![...results.values()].includes("failed")) results.set(`${plan.runner} (exit code)`, "failed");
    return { ok: true, runner: plan.runner, results };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const inFlight = new Map<string, Promise<TestRun>>();

function cachePath(key: string): string {
  return join(getLaxDir(), "merge-gate", `${key}.json`);
}

/** The base's results at `baseSha`, for the project at `projectRel` in it. A
 *  base with no tests the gate can find has none: every test on the branch
 *  is then new, and must pass. */
export function baselineRun(repoRoot: string, baseSha: string, projectRel: string, opId: string, signal?: AbortSignal): Promise<TestRun> {
  const key = createHash("sha256").update(`${repoRoot}\n${baseSha}\n${projectRel}`).digest("hex").slice(0, 32);
  try {
    const saved = JSON.parse(readFileSync(cachePath(key), "utf-8")) as { runner: string | null; results: Array<[string, TestOutcome]> };
    return Promise.resolve({ ok: true, runner: saved.runner, results: new Map(saved.results) });
  } catch { /* not run yet */ }
  const running = inFlight.get(key);
  if (running) return running;
  const run = runBaseline(repoRoot, baseSha, projectRel, opId, signal).then((r) => {
    if (r.ok) {
      mkdirSync(join(getLaxDir(), "merge-gate"), { recursive: true });
      writeFileSync(cachePath(key), JSON.stringify({ runner: r.runner, results: [...r.results] }));
    }
    return r;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function runBaseline(repoRoot: string, baseSha: string, projectRel: string, opId: string, signal?: AbortSignal): Promise<TestRun> {
  const path = join(WORKTREE_BASE, `base-${baseSha.slice(0, 10)}-${randomBytes(3).toString("hex")}`);
  try {
    git(["worktree", "add", "--detach", path, baseSha], repoRoot);
  } catch (e) {
    return { ok: false, why: `could not check out the base: ${(e as Error).message.split("\n")[0]}` };
  }
  try {
    const projectDir = join(path, projectRel);
    const plan = existsSync(projectDir) ? testPlanFor(projectDir) : null;
    if (!plan) return { ok: true, runner: null, results: new Map() };
    if (existsSync(join(projectDir, "package-lock.json"))) {
      const installed = await installLockfileDependencies(projectDir, opId, signal);
      if (!installed.ok) return { ok: false, why: `npm ci failed on the base: ${installed.why}` };
    }
    return await runTests(plan, projectDir, opId, signal);
  } finally {
    try { git(worktreeRemoveArgs(path), repoRoot); }
    catch (e) { logger.warn(`[merge-gate] the base checkout at ${path} could not be removed: ${(e as Error).message.split("\n")[0]}`); }
  }
}

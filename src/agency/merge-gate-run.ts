/**
 * Running a project's tests for the merge gate: on the worker's branch, and on
 * the base it would merge into, in a checkout of that base the harness makes
 * for itself (the owner's own checkout is never touched, and may hold edits).
 *
 * Every command goes through the harness seam (kill switch, audit record, the
 * shell cage). A base's results are kept per commit: four workers cut from one
 * base run its tests once.
 *
 * One suite runs at a time, whichever worker's gate asked for it. Two at once
 * share ports, temp folders and the processor, and a test that fails for that
 * reads as a failure the branch caused: LAX's own suite fails 12 tests under
 * its own load that pass when their files run alone (2026-12-12).
 *
 * A run's limit follows the suite: twice what its last whole run took here,
 * and never under an hour. A fixed 30 minutes sat on a suite measured at 24.5
 * and 29.3 minutes, so a busy machine alone kept a branch.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { git, logger, WORKTREE_BASE, worktreeRemoveArgs } from "./worktree-core.js";
import { installLockfileDependencies } from "./worktree-deps.js";
import { filesHolding, testPlanFor, wholeRunResults, type TestOutcome, type TestPlan, type TestResults } from "./merge-gate-tests.js";

/** The limit for a suite never timed here. A run cut off is a kept branch,
 *  never a merge. */
const FIRST_RUN_LIMIT_MS = 60 * 60_000;
/** A suite that hangs holds every other gate's run for this long at most. */
const LONGEST_RUN_LIMIT_MS = 4 * 60 * 60_000;

/** `ms`: how long the run took; absent for results read from an earlier run.
 *  `notStarted`: the runner was never called (shell access off, the run
 *  stopped), so the code under test cannot be why there are no results. */
export type TestRun = { ok: true; runner: string | null; results: TestResults; ms?: number } | { ok: false; why: string; notStarted?: true };

function tail(text: string): string {
  return text.trim().split("\n").filter(Boolean).slice(-3).join(" / ").slice(0, 300) || "no output";
}

function cachePath(key: string): string {
  return join(getLaxDir(), "merge-gate", `${key}.json`);
}

function keep(key: string, value: unknown): void {
  mkdirSync(join(getLaxDir(), "merge-gate"), { recursive: true });
  writeFileSync(cachePath(key), JSON.stringify(value));
}

/** One project's suite, whichever commit or checkout of it runs. */
export function suiteOf(repoRoot: string, projectRel: string): string {
  return `suite-${createHash("sha256").update(`${repoRoot}\n${projectRel}`).digest("hex").slice(0, 32)}`;
}

/** The limit for a suite whose last whole run took `lastMs` (0: never timed). */
export function runLimitMs(lastMs: number): number {
  return Math.min(LONGEST_RUN_LIMIT_MS, Math.max(FIRST_RUN_LIMIT_MS, 2 * lastMs));
}

function lastRunMs(suite: string): number {
  try { return Number((JSON.parse(readFileSync(cachePath(suite), "utf-8")) as { ms?: unknown }).ms) || 0; } catch { return 0; }
}

/** What a whole run took, or the limit one was cut off at: the next run gets
 *  twice that, so no limit stays under a suite that outgrew it. */
function noteRunMs(suite: string, ms: number): void {
  try { keep(suite, { ms }); }
  catch (e) { logger.warn(`[merge-gate] the suite's run time could not be kept: ${(e as Error).message.split("\n")[0]}`); }
}

let lastRun: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = lastRun.then(run);
  lastRun = next.catch(() => undefined);
  return next;
}

/** Run `plan` in `projectDir` and read one result per test, after any run
 *  another gate has going. `suite` (suiteOf) is whose run time sets the limit.
 *  `onlyFiles` runs those test files alone, for a plan that can (`plan.only`). */
export function runTests(plan: TestPlan, projectDir: string, suite: string, opId: string, signal?: AbortSignal, onlyFiles?: string[]): Promise<TestRun> {
  return oneAtATime(() => runSuite(plan, projectDir, suite, opId, signal, onlyFiles));
}

async function runSuite(plan: TestPlan, projectDir: string, suite: string, opId: string, signal?: AbortSignal, onlyFiles?: string[]): Promise<TestRun> {
  if (signal?.aborted) return { ok: false, why: "the run was stopped before the tests started", notStarted: true };
  if (onlyFiles && !plan.only) return { ok: false, why: `${plan.runner} cannot be given the files to run` };
  const scratch = mkdtempSync(join(tmpdir(), "lax-merge-gate-"));
  const reportFile = join(scratch, "report").replace(/\\/g, "/");
  const limit = runLimitMs(lastRunMs(suite));
  const started = Date.now();
  // Only a whole run says how long the suite takes.
  const timed = (ms: number) => { if (!onlyFiles) noteRunMs(suite, ms); };
  try {
    const { executeHarnessCommand } = await import("../tool-execution/harness-exec.js");
    const command = onlyFiles ? plan.only!(reportFile, onlyFiles) : plan.command(reportFile);
    const r = await executeHarnessCommand({ command, cwd: projectDir, timeoutMs: limit, purpose: "merge-gate", opId, signal });
    if (r.status === "blocked") return { ok: false, why: `shell access is off: ${r.output}`, notStarted: true };
    if (r.status === "timeout") {
      timed(limit);
      return { ok: false, why: `${plan.runner} did not finish in ${Math.round(limit / 60_000)} minutes${onlyFiles ? "" : `; the next run gets ${Math.round(runLimitMs(limit) / 60_000)}`}` };
    }
    const ms = Date.now() - started;
    if (!plan.perTest) {
      timed(ms);
      return { ok: true, runner: plan.runner, results: wholeRunResults(plan.runner, r.ok), ms };
    }
    let report = "";
    try { report = readFileSync(reportFile, "utf-8"); } catch { /* the runner wrote none */ }
    let results: TestResults;
    try { results = plan.parse(report, projectDir); } catch { results = new Map(); }
    if (results.size === 0) return { ok: false, why: `${plan.runner} reported no tests (${tail(report || r.output)})` };
    // A run that exits non-zero with every test passed broke somewhere the
    // tests do not name (an unhandled error, a failed setup): that counts.
    if (!r.ok && ![...results.values()].includes("failed")) results.set(`${plan.runner} (exit code)`, "failed");
    timed(ms);
    return { ok: true, runner: plan.runner, results, ms };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const inFlight = new Map<string, Promise<TestRun>>();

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
    if (r.ok) keep(key, { runner: r.runner, results: [...r.results] });
    return r;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

/**
 * The base's results, with each failing test's file run again alone and a
 * test that passes there counted as passing. A test that fails on the base
 * only under the whole suite's load would otherwise be kept as "already
 * failing", and a branch that breaks it for good would merge: the gate
 * excuses any failure the base has too. Left as the whole run had them when
 * the files cannot be run alone, which the log says.
 */
async function failuresRunAlone(run: TestRun, plan: TestPlan, projectDir: string, suite: string, opId: string, signal?: AbortSignal): Promise<TestRun> {
  if (!run.ok) return run;
  const failed = [...run.results].filter(([, outcome]) => outcome === "failed").map(([id]) => id);
  if (!failed.length) return run;
  const files = filesHolding(failed, plan);
  const alone: TestRun = files ? await runTests(plan, projectDir, suite, opId, signal, files) : { ok: false, why: `${plan.runner} cannot be given them, or they are more than one run takes` };
  if (!alone.ok) {
    logger.warn(`[merge-gate] the base's ${failed.length} failing test(s) were not run alone (${alone.why}): a branch failing one of them is excused as already failing`);
    return run;
  }
  for (const id of failed) if (alone.results.get(id) === "passed") run.results.set(id, "passed");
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
    const suite = suiteOf(repoRoot, projectRel);
    return await failuresRunAlone(await runTests(plan, projectDir, suite, opId, signal), plan, projectDir, suite, opId, signal);
  } finally {
    try { git(worktreeRemoveArgs(path), repoRoot); }
    catch (e) { logger.warn(`[merge-gate] the base checkout at ${path} could not be removed: ${(e as Error).message.split("\n")[0]}`); }
  }
}

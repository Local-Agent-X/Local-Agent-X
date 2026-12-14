/**
 * Running a project's tests for the merge gate: on the worker's branch, and on
 * the base it would merge into, in a checkout of that base the harness makes
 * for itself (the owner's own checkout is never touched, and may hold edits).
 *
 * Every command goes through the harness seam (kill switch, audit record, the
 * shell cage). A base's results are kept per commit, with the files they
 * cover: four workers cut from one base run each of its files once. Which
 * files a branch needs from its base is merge-gate-scope.ts.
 *
 * One suite runs at a time, whichever worker's gate asked for it. Two at once
 * share ports, temp folders and the processor, and a test that fails for that
 * reads as a failure the branch caused: LAX's own suite fails 12 tests under
 * its own load that pass when their files run alone (2026-12-12).
 *
 * A run's limit follows the suite: twice what the base's last whole run took
 * here, and never under an hour. A fixed 30 minutes sat on a suite measured at
 * 24.5 and 29.3 minutes, so a busy machine alone kept a branch. Only the
 * base's whole run sets it. A branch's run that hit the limit once doubled it
 * for every later gate (60, 120, 240 minutes), with all of them queued behind
 * the one that hung: a branch is cut off at the limit the base earned, and
 * the next worker's gate gets the same one.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { gitAsync, logger, markCheckoutInUse, releaseCheckout, WORKTREE_BASE, worktreeRemoveArgs } from "./worktree-core.js";
import { installedFromLockfile, installLockfileDependencies } from "./worktree-deps.js";
import { baseView, filesOf, scopedBaseView, secondLook, testPlanFor, wholeRunResults, withoutCheckout, type BaseView, type TestOutcome, type TestPlan, type TestResults } from "./merge-gate-tests.js";
import { noteKnownTests } from "./merge-gate-scope.js";

/** The limit for a suite never timed here. A run cut off is a kept branch,
 *  never a merge. */
const FIRST_RUN_LIMIT_MS = 60 * 60_000;
/** A base that hangs holds every other gate's run for this long at most. */
const LONGEST_RUN_LIMIT_MS = 4 * 60 * 60_000;
/** Test files given to one run: the shell line that names them has a length limit. */
const FILES_IN_ONE_RUN = 20;
/** Files whose tests a base named differently on two runs, run twice on the next base too. */
const FILES_RUN_TWICE = 40;
/** Tests a base has failed under its whole suite's load and passed alone, kept for the suite. */
const LOAD_FAILURES_KEPT = 200;

/** `outside`: the reason lies outside the code under test (shell access off,
 *  the run stopped), so that code cannot be why there are no results.
 *  `noReport`: the runner ran and gave no results. */
export type NoRun = { ok: false; why: string; outside?: true; noReport?: true };
/** `ms`: how long the run took; absent for results read from an earlier run. */
export type TestRun = { ok: true; runner: string | null; results: TestResults; ms?: number } | NoRun;
/** The base's whole run with what its own second look showed (merge-gate-tests.ts `baseView`). */
export type BaseRun = ({ ok: true; runner: string | null; ms?: number } & BaseView) | NoRun;
/** The base's kept results after another run of it, and that run's outcomes
 *  (`now`) under the kept results' names. */
export type BaseAgain = (BaseRun & { ok: true; now: TestResults }) | NoRun;

export interface RunOptions {
  /** Run these test files alone, for a plan that can (`plan.only`). */
  files?: string[];
  /** The run is of the base: its whole run is the one that times the suite. */
  ofBase?: true;
}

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

/** The limit for a suite whose base's last whole run took `lastMs` (0: never timed). */
export function runLimitMs(lastMs: number): number {
  return Math.min(LONGEST_RUN_LIMIT_MS, Math.max(FIRST_RUN_LIMIT_MS, 2 * lastMs));
}

/** What is kept about a suite between gates. `ms`: what the base's last whole
 *  run took, or the limit it was cut off at. `twice`: test files a base named
 *  differently on two runs; the next base runs them twice while its checkout
 *  is there, so no branch waits for a second checkout to find it out again.
 *  `underLoad`: tests some base of the suite failed under its whole suite's
 *  load and passed alone (merge-gate-attribute.ts runs the base's control
 *  first for a branch failing only those). */
interface SuiteRecord { ms: number; twice: string[]; underLoad: string[] }

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((f): f is string => typeof f === "string") : []);

function suiteRecord(suite: string): SuiteRecord {
  try {
    const saved = JSON.parse(readFileSync(cachePath(suite), "utf-8")) as Partial<SuiteRecord>;
    return { ms: Number(saved.ms) || 0, twice: strings(saved.twice), underLoad: strings(saved.underLoad) };
  } catch { return { ms: 0, twice: [], underLoad: [] }; } // never timed here
}

/** Tests some base of `suite` has failed under its whole suite's load and passed alone. */
export function loadFailuresSeen(suite: string): ReadonlySet<string> {
  return new Set(suiteRecord(suite).underLoad);
}

function noteSuite(suite: string, change: Partial<SuiteRecord>): void {
  try { keep(suite, { ...suiteRecord(suite), ...change }); }
  catch (e) { logger.warn(`[merge-gate] the suite's record could not be kept: ${(e as Error).message.split("\n")[0]}`); }
}

let lastRun: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(run: () => Promise<T>): Promise<T> {
  const next = lastRun.then(run);
  lastRun = next.catch(() => undefined);
  return next;
}

/** Run `plan` in `projectDir` and read one result per test, after any run
 *  another gate has going. `suite` (suiteOf) is whose run time sets the limit. */
export function runTests(plan: TestPlan, projectDir: string, suite: string, opId: string, signal?: AbortSignal, opts: RunOptions = {}): Promise<TestRun> {
  return oneAtATime(() => runSuite(plan, projectDir, suite, opId, signal, opts));
}

/** The whole suite, and once more when the run gave no results at all: a
 *  runner that was killed or ran out of memory leaves the same nothing as a
 *  broken config does, and only the second of those happens every time. */
export async function runWholeSuite(plan: TestPlan, projectDir: string, suite: string, opId: string, signal?: AbortSignal, ofBase?: true): Promise<TestRun> {
  const first = await runTests(plan, projectDir, suite, opId, signal, { ofBase });
  return !first.ok && first.noReport ? runTests(plan, projectDir, suite, opId, signal, { ofBase }) : first;
}

/** `files` run alone, in as many runs as one shell line each holds, read as one. */
export async function runFilesAlone(plan: TestPlan, projectDir: string, suite: string, opId: string, signal: AbortSignal | undefined, files: string[], ofBase?: true): Promise<TestRun> {
  const results: TestResults = new Map();
  const started = Date.now();
  for (let i = 0; i < files.length; i += FILES_IN_ONE_RUN) {
    const part = await runTests(plan, projectDir, suite, opId, signal, { files: files.slice(i, i + FILES_IN_ONE_RUN), ofBase });
    if (!part.ok) return part;
    for (const [id, outcome] of part.results) results.set(id, outcome);
  }
  return { ok: true, runner: plan.runner, results, ms: Date.now() - started };
}

/**
 * The checkout's dependencies as its lockfile has them, installed by the
 * harness before its tests run. The base's checkout is new and always
 * installs. A worker's has them from when the worker started, unless that
 * install did not finish or the worker changed the lockfile since: its tests
 * then ran on half an install, and every failure for that read as the
 * branch's (an install cut off at its limit, 2026-12-13).
 */
export function readyToRun(projectDir: string, opId: string, signal?: AbortSignal, ofBase?: true): Promise<{ ok: true } | NoRun> {
  if (!existsSync(join(projectDir, "package-lock.json")) || installedFromLockfile(projectDir)) return Promise.resolve({ ok: true });
  return oneAtATime(async () => {
    if (signal?.aborted) return { ok: false, why: "the run was stopped before the tests started", outside: true };
    const started = Date.now();
    const installed = await installLockfileDependencies(projectDir, opId, signal, ofBase ? "base-deps" : "worktree-deps");
    logger.info(`[merge-gate] npm ci in ${projectDir}: ${installed.ok ? "installed" : "failed"} in ${Math.round((Date.now() - started) / 1000)}s`);
    if (installed.ok) return { ok: true };
    return { ok: false, why: `npm ci failed: ${installed.why}`, ...(signal?.aborted ? { outside: true as const } : {}) };
  });
}

async function runSuite(plan: TestPlan, projectDir: string, suite: string, opId: string, signal: AbortSignal | undefined, opts: RunOptions): Promise<TestRun> {
  if (signal?.aborted) return { ok: false, why: "the run was stopped before the tests started", outside: true };
  if (opts.files && !plan.only) return { ok: false, why: `${plan.runner} cannot be given the files to run` };
  const scratch = mkdtempSync(join(tmpdir(), "lax-merge-gate-"));
  const reportFile = join(scratch, "report").replace(/\\/g, "/");
  const limit = runLimitMs(suiteRecord(suite).ms);
  // Only the base's whole run says how long the suite takes.
  const timed = (ms: number) => { if (opts.ofBase && !opts.files) noteSuite(suite, { ms }); };
  const started = Date.now();
  const took = (outcome: string) => logger.info(`[merge-gate] ${plan.runner} on the ${opts.ofBase ? "base" : "branch"}, ${opts.files ? `${opts.files.length} file(s) alone` : "the whole suite"}: ${outcome} in ${Math.round((Date.now() - started) / 1000)}s`);
  try {
    const { executeHarnessCommand } = await import("../tool-execution/harness-exec.js");
    const command = opts.files ? plan.only!(reportFile, opts.files) : plan.command(reportFile);
    const r = await executeHarnessCommand({ command, cwd: projectDir, timeoutMs: limit, purpose: "merge-gate", opId, signal });
    if (r.status === "blocked") return { ok: false, why: `shell access is off: ${r.output}`, outside: true };
    // Stopped part-way (the owner's stop, the server closing): the runner was
    // ended before it wrote its report, which the code under test did not do.
    if (signal?.aborted) return { ok: false, why: "the run was stopped before the tests finished", outside: true };
    if (r.status === "timeout") {
      timed(limit);
      took("cut off at the limit");
      const next = opts.ofBase && !opts.files ? `; the next run gets ${Math.round(runLimitMs(limit) / 60_000)}` : "";
      return { ok: false, why: `${plan.runner} did not finish in ${Math.round(limit / 60_000)} minutes${next}` };
    }
    const ms = Date.now() - started;
    if (!plan.perTest) {
      timed(ms);
      took(r.ok ? "passed" : "failed");
      return { ok: true, runner: plan.runner, results: wholeRunResults(plan.runner, r.ok), ms };
    }
    let report = "";
    try { report = readFileSync(reportFile, "utf-8"); } catch { /* the runner wrote none */ }
    let results: TestResults;
    try { results = withoutCheckout(plan.parse(report, projectDir), projectDir); } catch { results = new Map(); }
    if (results.size === 0) {
      took("no results");
      return { ok: false, why: `${plan.runner} reported no tests (${tail(report || r.output)})`, noReport: true };
    }
    // A run that exits non-zero with every test passed broke somewhere the
    // tests do not name (an unhandled error, a failed setup): that counts.
    if (!r.ok && ![...results.values()].includes("failed")) results.set(`${plan.runner} (exit code)`, "failed");
    timed(ms);
    took(`${results.size} result(s), ${[...results.values()].filter((o) => o === "failed").length} failed`);
    return { ok: true, runner: plan.runner, results, ms };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A base's results as kept. Results kept before the base's second look was
 *  kept with them (no `underLoad`, `unstable`, `twice`) read as one whole run
 *  that showed nothing more: no test is excused on their word, and whatever a
 *  branch needs shown is found by running the base again. Results kept before
 *  `files` came from whole runs. */
interface SavedBase { runner: string | null; results: Array<[string, TestOutcome]>; underLoad: string[]; unstable: string[]; twice: string[]; wholeRuns: number; files?: string[] | null }
export type KeptBase = BaseRun & { ok: true };

function baseKey(repoRoot: string, baseSha: string, projectRel: string): string {
  return createHash("sha256").update(`${repoRoot}\n${baseSha}\n${projectRel}`).digest("hex").slice(0, 32);
}

function savedBase(key: string): KeptBase | null {
  try {
    const saved = JSON.parse(readFileSync(cachePath(key), "utf-8")) as Partial<SavedBase>;
    if (!Array.isArray(saved.results)) return null;
    return {
      ok: true, runner: saved.runner ?? null, results: new Map(saved.results), underLoad: new Set(saved.underLoad),
      unstable: new Set(saved.unstable), twice: new Set(saved.twice),
      wholeRuns: Array.isArray(saved.files) ? Number(saved.wholeRuns) || 0 : Number(saved.wholeRuns) || 1,
      files: Array.isArray(saved.files) ? new Set(saved.files) : null,
    };
  } catch { return null; }
}

function keepBase(key: string, base: KeptBase, suite: string): void {
  const saved: SavedBase = {
    runner: base.runner, results: [...base.results], underLoad: [...base.underLoad],
    unstable: [...base.unstable], twice: [...base.twice], wholeRuns: base.wholeRuns, files: base.files && [...base.files],
  };
  keep(key, saved);
  const record = suiteRecord(suite);
  const twice = [...new Set([...record.twice, ...filesOf(base.unstable)])];
  const underLoad = [...new Set([...record.underLoad, ...base.underLoad])];
  if (twice.length || underLoad.length) noteSuite(suite, { twice: twice.slice(-FILES_RUN_TWICE), underLoad: underLoad.slice(-LOAD_FAILURES_KEPT) });
}

/** The test files of `scope` that `saved` does not cover, null for the whole
 *  suite when it does not cover that. */
function notCovered(saved: KeptBase | null, scope: string[] | null): string[] | null {
  if (!saved) return scope;
  if (saved.files === null) return [];
  const covered = saved.files;
  return scope === null ? null : scope.filter((file) => !covered.has(file));
}

/** `saved` with what a later run of the same base showed. A whole run's
 *  results take the place of results for some files. */
function withMore(saved: KeptBase, more: KeptBase): KeptBase {
  const union = <T>(a: Iterable<T>, b: Iterable<T>) => new Set([...a, ...b]);
  return {
    ok: true, runner: more.runner,
    results: more.files === null ? new Map(more.results) : new Map([...saved.results, ...more.results]),
    underLoad: union(saved.underLoad, more.underLoad), unstable: union(saved.unstable, more.unstable), twice: union(saved.twice, more.twice),
    wholeRuns: saved.wholeRuns + more.wholeRuns,
    files: more.files === null || saved.files === null ? null : union(saved.files, more.files),
  };
}

const inFlight = new Map<string, Promise<BaseRun>>();

/** The base's results at `baseSha` for the test files of `scope` (null: the
 *  whole suite), for the project at `projectRel` in it, added to what is kept
 *  for that commit. A base with no tests the gate can find has none: every
 *  test on the branch is then new, and must pass. */
export function baselineRun(repoRoot: string, baseSha: string, projectRel: string, scope: string[] | null, opId: string, signal?: AbortSignal): Promise<BaseRun> {
  const key = baseKey(repoRoot, baseSha, projectRel);
  const running = inFlight.get(key);
  // One run of a commit at a time: the next asks again once that one is kept.
  const again = () => baselineRun(repoRoot, baseSha, projectRel, scope, opId, signal);
  if (running) return running.then(again, again);
  const saved = savedBase(key);
  const missing = notCovered(saved, scope);
  if (saved && missing?.length === 0) return Promise.resolve(saved);
  const suite = suiteOf(repoRoot, projectRel);
  const noTests: BaseRun = { ok: true, runner: null, ...baseView(new Map()) };
  const run = onBase<BaseRun>(repoRoot, baseSha, projectRel, opId, signal, noTests, async (plan, projectDir, ready) => {
    if (missing !== null) return scopedRun(plan, projectDir, suite, missing, opId, signal, ready);
    const installed = await ready();
    return installed.ok ? wholeRunWithSecondLook(plan, projectDir, suite, opId, signal) : installed;
  }).then((r): BaseRun => {
    if (!r.ok) return r;
    const kept = saved ? withMore(saved, r) : r;
    keepBase(key, kept, suite);
    return { ...kept, ms: r.ms };
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

/** `files` of the base run alone, and once more those the suite's record has
 *  a base naming differently on two runs. A file the base does not have is
 *  covered with no tests: the branch's tests there are new. */
async function scopedRun(plan: TestPlan, projectDir: string, suite: string, files: string[], opId: string, signal: AbortSignal | undefined, ready: () => Promise<{ ok: true } | NoRun>): Promise<BaseRun> {
  const present = files.filter((file) => existsSync(join(projectDir, file)));
  if (!present.length) return { ok: true, runner: plan.runner, ...scopedBaseView(files, new Map()) };
  const installed = await ready();
  if (!installed.ok) return installed;
  const alone = await runFilesAlone(plan, projectDir, suite, opId, signal, present, true);
  if (!alone.ok) return alone;
  const twice = suiteRecord(suite).twice.filter((file) => present.includes(file));
  const again = twice.length ? await runFilesAlone(plan, projectDir, suite, opId, signal, twice, true) : null;
  return { ok: true, runner: plan.runner, ms: alone.ms, ...scopedBaseView(files, alone.results, again?.ok ? again.results : undefined) };
}

/** A checkout of the base for as long as `run` takes; `ready` installs its
 *  dependencies, for a run that runs anything. `none`: what a base with no
 *  tests the gate can find gives. */
async function onBase<T>(repoRoot: string, baseSha: string, projectRel: string, opId: string, signal: AbortSignal | undefined, none: T, run: (plan: TestPlan, projectDir: string, ready: () => Promise<{ ok: true } | NoRun>) => Promise<T | NoRun>): Promise<T | NoRun> {
  const path = join(WORKTREE_BASE, `base-${baseSha.slice(0, 10)}-${randomBytes(3).toString("hex")}`);
  markCheckoutInUse(path);
  try {
    await gitAsync(["worktree", "add", "--detach", path, baseSha], repoRoot);
  } catch (e) {
    releaseCheckout(path);
    return { ok: false, why: `could not check out the base: ${(e as Error).message.split("\n")[0]}` };
  }
  try {
    const projectDir = join(path, projectRel);
    const plan = existsSync(projectDir) ? testPlanFor(projectDir) : null;
    if (!plan) return none;
    const ready = async (): Promise<{ ok: true } | NoRun> => {
      const installed = await readyToRun(projectDir, opId, signal, true);
      return installed.ok ? installed : { ...installed, why: installed.why.replace(/^npm ci failed/, "npm ci failed on the base") };
    };
    return await run(plan, projectDir, ready);
  } finally {
    try { await gitAsync(worktreeRemoveArgs(path), repoRoot); }
    catch (e) { logger.warn(`[merge-gate] the base checkout at ${path} could not be removed: ${(e as Error).message.split("\n")[0]}`); }
    releaseCheckout(path);
  }
}

/**
 * The base's whole run, then its failing tests' files run again alone, with
 * the files an earlier base named differently on two runs. What the two runs
 * show together is `baseView`: which tests fail on the base only under the
 * whole suite's load, and which it names differently from one run to the
 * next. Without the second run (a runner that cannot be given files, a run
 * that did not finish) the whole run's failures stand, which the log says.
 */
async function wholeRunWithSecondLook(plan: TestPlan, projectDir: string, suite: string, opId: string, signal?: AbortSignal): Promise<BaseRun> {
  const whole = await runWholeSuite(plan, projectDir, suite, opId, signal, true);
  if (!whole.ok) return whole;
  noteKnownTests(suite, whole.results);
  const failed = [...whole.results].filter(([, outcome]) => outcome === "failed").map(([id]) => id);
  const known = new Set(filesOf(whole.results.keys()));
  const files = plan.only ? [...new Set([...filesOf(failed), ...suiteRecord(suite).twice.filter((f) => known.has(f))])] : [];
  if (!files.length) return { ok: true, runner: plan.runner, ms: whole.ms, ...baseView(whole.results) };
  const alone = await runFilesAlone(plan, projectDir, suite, opId, signal, files, true);
  if (!alone.ok) {
    if (alone.outside) return alone;
    logger.warn(`[merge-gate] the base's ${failed.length} failing test(s) were not run alone (${alone.why}): a branch failing one of them is excused as already failing`);
  }
  return { ok: true, runner: plan.runner, ms: whole.ms, ...baseView(whole.results, alone.ok ? alone.results : undefined) };
}

/**
 * The base run a second time, on a fresh checkout, to settle what one run of
 * it cannot: `files` alone (do two runs of the base name their tests alike,
 * and does it still pass them now?) or, with null, the whole suite (does the
 * base fail under its own load what a branch failed under load?). What it
 * shows is added to the base's kept results, so the next branch cut from this
 * base has it without the run. `now`: the second run's outcomes, under the
 * first run's names.
 */
export function baseSecondLook(repoRoot: string, baseSha: string, projectRel: string, files: string[] | null, opId: string, signal?: AbortSignal): Promise<BaseAgain> {
  const key = baseKey(repoRoot, baseSha, projectRel);
  const suite = suiteOf(repoRoot, projectRel);
  const none: BaseAgain = { ok: false, why: "the base has no tests the harness can run" };
  return onBase<BaseAgain>(repoRoot, baseSha, projectRel, opId, signal, none, async (plan, projectDir, ready) => {
    const installed = await ready();
    if (!installed.ok) return installed;
    const whole = files ? null : await wholeRunWithSecondLook(plan, projectDir, suite, opId, signal);
    const second = whole ?? await runFilesAlone(plan, projectDir, suite, opId, signal, files ?? [], true);
    if (!second.ok) return second;
    const first = savedBase(key);
    if (!first) return { ok: false, why: "the base's first results are no longer kept" };
    const look = secondLook(first.results, second.results);
    for (const id of look.unstable) first.unstable.add(id);
    for (const group of look.groups) first.twice.add(group);
    if (whole?.ok) {
      first.wholeRuns++;
      // Passed in the first whole run and failed in this one, alone or only
      // under the suite: the base itself does not pass it every time. A test
      // the first run had as failing stays so, whatever this run made of it.
      for (const [id, outcome] of whole.results) {
        const known = look.firstId(id);
        if (first.results.get(known) === "passed" && (outcome === "failed" || whole.underLoad.has(id))) first.underLoad.add(known);
      }
    }
    keepBase(key, first, suite);
    return { ...first, ms: second.ms, now: look.results };
  });
}

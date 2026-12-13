/**
 * A project's tests as the merge gate reads them: which runner to call, how
 * to ask it for one result per test, and how to compare two runs.
 *
 * Per-test results, not an exit code, because the gate compares the branch
 * with its base: a base that is already red (66 failing on LAX's main,
 * 2026-12-11) would block every branch on an exit code, and "the same number
 * failed" hides a branch that fixed one test and broke another. A runner whose
 * per-test results the gate cannot read gives one result, the whole run.
 *
 * Pure apart from reading the project's own files: running is
 * merge-gate-run.ts.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export type TestOutcome = "passed" | "failed" | "skipped";

/** One test id → how it ended, in the order the runner reported them. An id
 *  is meant to be the same across checkouts of one repo: file paths in it are
 *  relative to the project folder, and the checkout's own path is taken out of
 *  a test's name (`withoutCheckout`). A name can still change from run to run
 *  (a random folder, a port); the gate shows that by running the file again
 *  (`secondLook`) and never reads such a name as an identity. */
export type TestResults = Map<string, TestOutcome>;

export interface TestPlan {
  /** Shown in the report: what ran. */
  runner: "vitest" | "jest" | "pytest" | "go" | "cargo" | "npm test";
  /** The shell line, writing its report to `reportFile`. */
  command: (reportFile: string) => string;
  /** Reads the report file (and, for a run with no report file, its output). */
  parse: (report: string, projectDir: string) => TestResults;
  /** False when the runner gives one result for the whole run. */
  perTest: boolean;
  /** The shell line that runs only `files` (test files, relative to the
   *  project folder), for a runner that can be given them. */
  only?: (reportFile: string, files: string[]) => string;
}

/** A file name that goes into a shell line as it is. A branch names its own
 *  test files, so anything a shell or the runner would read as more than a
 *  name is not one. */
const PLAIN_FILE = /^[\w@.][\w@.+\-/]*$/;

/** The test file a result's id names, when the id names one. */
export function testFileOf(id: string): string | null {
  const file = id.endsWith(" (file)") ? id.slice(0, -" (file)".length) : id.includes(" > ") ? id.slice(0, id.indexOf(" > ")) : "";
  return PLAIN_FILE.test(file) ? file : null;
}

/** The test files `ids` name, each once. An id that names none is left out. */
export function filesOf(ids: Iterable<string>): string[] {
  const files = new Set<string>();
  for (const id of ids) {
    const file = testFileOf(id);
    if (file) files.add(file);
  }
  return [...files];
}

/** The npm placeholder `npm init` writes: no tests. */
const NPM_PLACEHOLDER = /no test specified/i;

function readJson(path: string): Record<string, unknown> | null {
  try { return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>; } catch { return null; }
}

/** How to run `projectDir`'s tests, or null when it has none the gate can find. */
export function testPlanFor(projectDir: string): TestPlan | null {
  const pkg = readJson(join(projectDir, "package.json"));
  if (pkg) {
    const deps = { ...(pkg.dependencies as object ?? {}), ...(pkg.devDependencies as object ?? {}) } as Record<string, string>;
    const script = ((pkg.scripts as Record<string, string> | undefined) ?? {}).test;
    if (deps.vitest) return jsonRunnerPlan("vitest", (f, files) => `node_modules/.bin/vitest run --reporter=json --outputFile="${f}"${files}`);
    if (deps.jest) return jsonRunnerPlan("jest", (f, files) => `node_modules/.bin/jest --json --outputFile="${f}"${files && ` --runTestsByPath${files}`}`);
    if (script && !NPM_PLACEHOLDER.test(script)) return wholeRunPlan("npm test", (f) => `npm test > "${f}" 2>&1`);
  }
  if (hasPytest(projectDir)) {
    return { runner: "pytest", perTest: true, command: (f) => `python -m pytest -q --junitxml="${f}"`, parse: parseJunitXml };
  }
  if (existsSync(join(projectDir, "go.mod"))) {
    return { runner: "go", perTest: true, command: (f) => `go test -json ./... > "${f}" 2>&1`, parse: parseGoTestJson };
  }
  if (existsSync(join(projectDir, "Cargo.toml"))) {
    return { runner: "cargo", perTest: true, command: (f) => `cargo test --no-fail-fast > "${f}" 2>&1`, parse: parseCargoTest };
  }
  return null;
}

function hasPytest(dir: string): boolean {
  if (existsSync(join(dir, "pytest.ini")) || existsSync(join(dir, "conftest.py"))) return true;
  try { if (readFileSync(join(dir, "pyproject.toml"), "utf-8").includes("[tool.pytest")) return true; } catch { /* none */ }
  try { return readdirSync(join(dir, "tests")).some((f) => /^test_.*\.py$/.test(f)); } catch { return false; }
}

/** `line` takes the files to run, each after a space, or "" for the whole suite. */
function jsonRunnerPlan(runner: "vitest" | "jest", line: (f: string, files: string) => string): TestPlan {
  return { runner, perTest: true, command: (f) => line(f, ""), only: (f, files) => line(f, files.map((file) => ` ${file}`).join("")), parse: parseJestJson };
}

/** A runner the gate cannot read per test: one result, the run's, which the
 *  caller sets from the exit code (`wholeRunResults`). */
function wholeRunPlan(runner: "npm test", command: (f: string) => string): TestPlan {
  return { runner, perTest: false, command, parse: () => new Map() };
}

export function wholeRunResults(runner: string, exitOk: boolean): TestResults {
  return new Map([[`${runner} (whole run)`, exitOk ? "passed" : "failed"]]);
}

function rel(file: string, projectDir: string): string {
  const r = isAbsolute(file) ? relative(projectDir, file) : file;
  return r.replace(/\\/g, "/");
}

function outcomeOf(status: string): TestOutcome {
  if (status === "passed") return "passed";
  if (status === "failed") return "failed";
  return "skipped";
}

/** Vitest's json reporter and jest's --json write the same shape. A file that
 *  failed to load has no assertions and a failed status: it counts as one
 *  failed test, so a branch that breaks a file's import is not read as green. */
export function parseJestJson(report: string, projectDir: string): TestResults {
  const out: TestResults = new Map();
  const doc = JSON.parse(report) as { testResults?: Array<{ name: string; status?: string; assertionResults?: Array<{ fullName?: string; title?: string; status: string }> }> };
  for (const file of doc.testResults ?? []) {
    const name = rel(file.name, projectDir);
    const tests = file.assertionResults ?? [];
    if (tests.length === 0 && file.status === "failed") out.set(`${name} (file)`, "failed");
    for (const t of tests) out.set(`${name} > ${t.fullName ?? t.title ?? ""}`, outcomeOf(t.status));
  }
  return out;
}

/** JUnit XML, as pytest writes it. */
export function parseJunitXml(report: string): TestResults {
  const out: TestResults = new Map();
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of report.matchAll(re)) {
    const attr = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(m[1])?.[1] ?? "";
    const body = m[3] ?? "";
    const outcome: TestOutcome = /<(failure|error)\b/.test(body) ? "failed" : /<skipped\b/.test(body) ? "skipped" : "passed";
    out.set(`${attr("classname")}::${attr("name")}`, outcome);
  }
  return out;
}

/** `go test -json`: one JSON object per line. A package that does not build
 *  fails with no test named: it counts as one failed test. */
export function parseGoTestJson(report: string): TestResults {
  const out: TestResults = new Map();
  for (const line of report.split("\n")) {
    if (!line.startsWith("{")) continue;
    let ev: { Action?: string; Package?: string; Test?: string };
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.Action !== "pass" && ev.Action !== "fail" && ev.Action !== "skip") continue;
    const outcome: TestOutcome = ev.Action === "pass" ? "passed" : ev.Action === "fail" ? "failed" : "skipped";
    if (ev.Test) out.set(`${ev.Package}/${ev.Test}`, outcome);
    else if (outcome === "failed") out.set(`${ev.Package} (package)`, "failed");
  }
  return out;
}

/** `cargo test` output: `test path::name ... ok|FAILED|ignored`. A crate that
 *  does not compile prints `error[...]` and no tests. */
export function parseCargoTest(report: string): TestResults {
  const out: TestResults = new Map();
  for (const m of report.matchAll(/^test (\S+) \.\.\. (ok|FAILED|ignored)/gm)) {
    out.set(m[1], m[2] === "ok" ? "passed" : m[2] === "FAILED" ? "failed" : "skipped");
  }
  if (out.size === 0 && /^error(\[E\d+\])?:/m.test(report)) out.set("cargo (does not compile)", "failed");
  return out;
}

/**
 * A run's ids with the checkout's own folder taken out of them. A test named
 * after a file it reads (`it.each(files)`) carries the checkout's path, so the
 * same test had one name on the base's checkout and another on the branch's,
 * and read as a passing test gone and a new one added (two in
 * test/synthetic-sessions.test.ts on LAX, 2026-12-13).
 */
export function withoutCheckout(results: TestResults, projectDir: string): TestResults {
  const native = resolve(projectDir);
  const forms = [...new Set([native.replace(/\\/g, "\\\\"), native, native.replace(/\\/g, "/")])];
  const flags = process.platform === "win32" ? "gi" : "g";
  const paths = forms.map((form) => new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags));
  const out: TestResults = new Map();
  for (const [id, outcome] of results) out.set(paths.reduce((name, path) => name.replace(path, "<project>"), id), outcome);
  return out;
}

/** Ends the id of a test file that failed to load (parseJestJson). */
const FILE_ID = " (file)";

/** Where a test sits: its file for vitest and jest, its class, package or
 *  module for the other runners. A test's place is its order within that. */
export function groupOf(id: string): string {
  if (id.endsWith(FILE_ID)) return id.slice(0, -FILE_ID.length);
  const at = id.indexOf(" > ");
  if (at >= 0) return id.slice(0, at);
  const cut = Math.max(id.lastIndexOf("::"), id.lastIndexOf("/"));
  return cut >= 0 ? id.slice(0, cut) : "";
}

function byGroup(results: TestResults): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const id of results.keys()) {
    if (id.endsWith(FILE_ID)) continue; // a file that did not load has no place among its tests
    const group = groupOf(id);
    const ids = groups.get(group);
    if (ids) ids.push(id);
    else groups.set(group, [id]);
  }
  return groups;
}

/**
 * The tests two runs name differently, matched by where they sit: between the
 * same two neighbours that both runs name alike, the same number of tests on
 * each side are the same tests, in order. Returns `b`'s id → `a`'s id.
 *
 * `loose` says whether a pair may be matched that way. By default every pair,
 * which is right for two runs of the same code. For a branch against its base
 * it must be narrower: a test the branch renamed or replaced sits at the same
 * place too, so only a name that two runs of the same code gave differently
 * (`secondLook`) is matched by place.
 */
export function sameByPlace(a: TestResults, b: TestResults, loose: (aId: string, bId: string) => boolean = () => true): Map<string, string> {
  const same = new Map<string, string>();
  const inA = byGroup(a);
  for (const [group, bIds] of byGroup(b)) {
    const aIds = inA.get(group) ?? [];
    let i = 0, j = 0;
    for (;;) {
      const onlyA: string[] = [], onlyB: string[] = [];
      while (i < aIds.length && !b.has(aIds[i])) onlyA.push(aIds[i++]);
      while (j < bIds.length && !a.has(bIds[j])) onlyB.push(bIds[j++]);
      if (onlyA.length === onlyB.length) onlyA.forEach((id, k) => { if (loose(id, onlyB[k])) same.set(onlyB[k], id); });
      // A neighbour both runs name, in another order: nothing after it has a place.
      if (i >= aIds.length || j >= bIds.length || aIds[i] !== bIds[j]) break;
      i++; j++;
    }
  }
  return same;
}

/**
 * What a second run of the same code made of the first run's tests. Two runs
 * of one code that name a test differently show its name is not an identity
 * (a random temp folder in the name: `...seam-NwSexs...` and `...seam-zAhKpt...`
 * from two runs of test/named-files-seam.test.ts, 2026-12-13).
 */
export function secondLook(first: TestResults, second: TestResults): SecondLook {
  const same = sameByPlace(first, second);
  const bySecond = new Map<string, TestOutcome>();
  const loaded = new Set<string>();
  for (const [id, outcome] of second) {
    bySecond.set(same.get(id) ?? id, outcome);
    if (!id.endsWith(FILE_ID)) loaded.add(groupOf(id));
  }
  // A file that failed to load in the first run and gave results in the second loaded there.
  const outcome = (id: string) => bySecond.get(id) ?? (id.endsWith(FILE_ID) && loaded.has(groupOf(id)) ? "passed" as const : undefined);
  return { outcome, firstId: (id) => same.get(id) ?? id, results: bySecond, groups: loaded, unstable: new Set(same.values()) };
}

export interface SecondLook {
  /** How the second run ended a test, by the first run's id for it. */
  outcome: (firstId: string) => TestOutcome | undefined;
  /** The first run's id for one of the second run's. */
  firstId: (secondId: string) => string;
  /** The second run's results, under the first run's ids. */
  results: TestResults;
  /** The files (classes, packages) whose tests the second run named. */
  groups: Set<string>;
  /** The first run's ids that the second run named differently at the same
   *  place. Only that counts: a test the second run does not have at all (its
   *  file did not load) says nothing about its name. */
  unstable: Set<string>;
}

export interface BaseView {
  /** Each test's outcome on the base; a test that failed only under the whole suite's load counts as passing. */
  results: TestResults;
  /** Failed in a whole run of the base and passed in another run of it, alone or whole. */
  underLoad: Set<string>;
  /** Named differently by two runs of the base. */
  unstable: Set<string>;
  /** The files (classes, packages) the base has run in two checkouts of it: a
   *  test there that is not `unstable` had the same name both times. */
  twice: Set<string>;
  /** Whole runs of the base these results come from. */
  wholeRuns: number;
  /** The test files these results cover, null for the whole suite. The base
   *  runs only the files where a branch's results can differ from it
   *  (merge-gate-scope.ts); a test outside them passed on the branch. */
  files: ReadonlySet<string> | null;
}

/** Whether two runs of the base have named the tests of `group`. */
export function ranTwice(base: BaseView, group: string): boolean {
  return base.wholeRuns > 1 || base.twice.has(group);
}

/**
 * What the base's runs showed: its whole run, and its failing tests' files
 * run alone. A test that fails on the base only under the whole suite's load
 * is not "already failing" (a branch that breaks it for good would merge, the
 * gate excusing any failure the base has too), and it is the one kind of test
 * a branch may fail in its own whole run without being held for it.
 */
export function baseView(whole: TestResults, alone?: TestResults): BaseView {
  const results: TestResults = new Map(whole);
  const underLoad = new Set<string>();
  if (!alone) return { results, underLoad, unstable: new Set(), twice: new Set(), wholeRuns: 1, files: null };
  const look = secondLook(whole, alone);
  for (const [id, outcome] of whole) {
    if (outcome !== "failed" || look.outcome(id) !== "passed") continue;
    results.set(id, "passed");
    underLoad.add(id);
  }
  // `twice` stays empty: a second run in the same checkout cannot show a name
  // that holds the checkout's own path, and such a name is not an identity.
  return { results, underLoad, unstable: look.unstable, twice: new Set(), wholeRuns: 1, files: null };
}

/**
 * The base's results for `files` run alone: no whole run, so nothing says
 * which of its tests fail only under the suite's load (a branch's test that
 * does is settled by the control runs, merge-gate-attribute.ts). `again`: some
 * of those files run a second time, which shows the names that differ between
 * two runs of the same code (`twice` stays empty, as in `baseView`).
 */
export function scopedBaseView(files: Iterable<string>, alone: TestResults, again?: TestResults): BaseView {
  const unstable = again ? secondLook(alone, again).unstable : new Set<string>();
  return { results: new Map(alone), underLoad: new Set(), unstable, twice: new Set(), wholeRuns: 0, files: new Set(files) };
}

export interface RunComparison {
  /** Failing on the branch and not failing on the base: passed there,
   *  skipped there, or new. Any one keeps the branch: a worker's own new test
   *  that fails says its work is not done, whatever the base did. */
  newlyFailing: string[];
  /** Passed on the base, absent on the branch: renamed, or removed. Any one
   *  keeps the branch too: deleting the test a change breaks is the one way
   *  past a gate that only reads failures. A rename costs a kept branch with
   *  the names listed; a hidden breakage would cost the owner's main. */
  gone: string[];
  /** Passed on the base, skipped on the branch: it did not run, so nothing
   *  says it still passes. Skipping the test a change breaks is the same way
   *  past the gate as deleting it. */
  skipped: string[];
  /** Passed on the base under a name that differs between two runs of it, and
   *  not matched to a test of the branch by place: the branch has another
   *  number of tests there, so nothing says whether this one is among them. */
  unplaced: string[];
  /** Failing on the base and not on the branch under that name: a test the
   *  branch fails in the same file under a name the base does not have may
   *  be this one, failing already. */
  absentFailing: string[];
  /** The branch's id → the base's, for the tests matched by their place. */
  same: Map<string, string>;
  /** Failing on the branch and already failing on the base. */
  alreadyFailing: number;
  passed: number;
  failed: number;
  /** On the branch and not on the base. */
  added: number;
}

/** `unstable`: the base's ids that a second run of the base named differently
 *  (`secondLook`). Only those are matched to the branch's by place. `files`:
 *  the test files the base's results cover (BaseView), null for all; a
 *  branch's passing test outside them is counted as passing and not as new. */
export function compareRuns(base: TestResults, branch: TestResults, unstable: ReadonlySet<string> = new Set(), files: ReadonlySet<string> | null = null): RunComparison {
  const same = unstable.size ? sameByPlace(base, branch, (baseId) => unstable.has(baseId)) : new Map<string, string>();
  const newlyFailing: string[] = [];
  const gone: string[] = [];
  const skipped: string[] = [];
  const unplaced: string[] = [];
  const onBranch = new Set<string>();
  let alreadyFailing = 0, passed = 0, failed = 0, added = 0;
  for (const [id, outcome] of branch) {
    if (files && outcome === "passed" && !files.has(testFileOf(id) ?? "")) { passed++; continue; }
    const baseId = same.get(id) ?? id;
    const before = base.get(baseId);
    if (before === undefined) added++;
    else onBranch.add(baseId);
    if (outcome === "passed") passed++;
    if (outcome === "skipped" && before === "passed") skipped.push(id);
    if (outcome !== "failed") continue;
    failed++;
    if (before === "failed") alreadyFailing++;
    else newlyFailing.push(id);
  }
  const absentFailing: string[] = [];
  for (const [id, outcome] of base) {
    if (onBranch.has(id) || (files && !files.has(testFileOf(id) ?? ""))) continue;
    if (outcome === "passed") (unstable.has(id) ? unplaced : gone).push(id);
    else if (outcome === "failed") absentFailing.push(id);
  }
  return { newlyFailing, gone, skipped, unplaced, absentFailing, same, alreadyFailing, passed, failed, added };
}

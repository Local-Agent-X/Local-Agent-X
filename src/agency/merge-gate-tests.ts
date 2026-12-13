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
import { isAbsolute, join, relative } from "node:path";

export type TestOutcome = "passed" | "failed" | "skipped";

/** One test id → how it ended. An id is stable across checkouts of one repo:
 *  file paths in it are relative to the project folder. */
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

/** More files than this are not run alone: the shell line that names them has a length limit. */
const FILES_RUN_ALONE = 20;

/** The test files holding `ids`, when the runner can be given files, every id
 *  names one, and they fit one shell line. Null otherwise. */
export function filesHolding(ids: string[], plan: TestPlan): string[] | null {
  if (!plan.only) return null;
  const files = new Set<string>();
  for (const id of ids) {
    const file = testFileOf(id);
    if (!file) return null;
    files.add(file);
  }
  return files.size <= FILES_RUN_ALONE ? [...files] : null;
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
  /** Failing on the branch and already failing on the base. */
  alreadyFailing: number;
  passed: number;
  failed: number;
  /** On the branch and not on the base. */
  added: number;
}

export function compareRuns(base: TestResults, branch: TestResults): RunComparison {
  const newlyFailing: string[] = [];
  const gone: string[] = [];
  let alreadyFailing = 0, passed = 0, failed = 0, added = 0;
  for (const [id, outcome] of branch) {
    if (!base.has(id)) added++;
    if (outcome === "passed") passed++;
    if (outcome !== "failed") continue;
    failed++;
    if (base.get(id) === "failed") alreadyFailing++;
    else newlyFailing.push(id);
  }
  for (const [id, outcome] of base) if (outcome === "passed" && !branch.has(id)) gone.push(id);
  return { newlyFailing, gone, alreadyFailing, passed, failed, added };
}

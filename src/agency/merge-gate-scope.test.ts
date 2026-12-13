/**
 * Which of the base's test files the merge gate runs (merge-gate-scope.ts):
 * the files where a branch's results can differ from the base's, or the
 * whole suite when that cannot be told.
 */
import { describe, it, expect } from "vitest";
import { baseScope, testsByFile, type KnownTests } from "./merge-gate-scope.js";
import type { TestOutcome, TestResults } from "./merge-gate-tests.js";

const run = (tests: Record<string, TestOutcome>): TestResults => new Map(Object.entries(tests));
const known = (tests: Record<string, TestOutcome>): KnownTests => testsByFile(Object.keys(tests));
const SUITE = { "a.test.ts > one": "passed", "a.test.ts > two": "passed", "b.test.ts > three": "passed" } as const;

describe("baseScope", () => {
  it("is empty for a branch on which every known test passed", () => {
    expect(baseScope(run(SUITE), known(SUITE), ["src/x.ts"], true)).toEqual([]);
  });

  it("holds the files of tests that failed, were skipped or did not load", () => {
    expect(baseScope(run({ ...SUITE, "a.test.ts > one": "failed" }), known(SUITE), [], true)).toEqual(["a.test.ts"]);
    expect(baseScope(run({ ...SUITE, "b.test.ts > three": "skipped" }), known(SUITE), [], true)).toEqual(["b.test.ts"]);
    expect(baseScope(run({ ...SUITE, "c.test.ts (file)": "failed" }), known(SUITE), [], true)).toEqual(["c.test.ts"]);
  });

  it("holds a file the branch ran without one of its known tests, or did not run", () => {
    const { ["a.test.ts > two"]: _gone, ...withoutTwo } = SUITE;
    expect(baseScope(run(withoutTwo), known(SUITE), [], true)).toEqual(["a.test.ts"]);
    const { ["b.test.ts > three"]: _file, ...withoutB } = SUITE;
    expect(baseScope(run(withoutB), known(SUITE), [], true)).toEqual(["b.test.ts"]);
  });

  it("holds a test file the branch changed, and leaves out changed files that are not tests", () => {
    expect(baseScope(run(SUITE), known(SUITE), ["b.test.ts", "src/x.ts", "README.md"], true)).toEqual(["b.test.ts"]);
  });

  it("does not hold a test the branch added that passes", () => {
    expect(baseScope(run({ ...SUITE, "c.test.ts > new": "passed" }), known(SUITE), [], true)).toEqual([]);
  });

  it("is the whole suite when the files cannot be told apart or given to the runner", () => {
    expect(baseScope(run(SUITE), null, [], true)).toBeNull(); // no known tests kept
    expect(baseScope(run({ ...SUITE, "a.test.ts > one": "failed" }), known(SUITE), [], false)).toBeNull(); // runner takes no files
    expect(baseScope(run({ ...SUITE, "vitest (exit code)": "failed" }), known(SUITE), [], true)).toBeNull(); // a failure that names no file
  });

  it("is the whole suite when the files would be most of it, past what one run holds", () => {
    const many: Record<string, TestOutcome> = {};
    for (let i = 0; i < 40; i++) many[`t${i}.test.ts > x`] = "passed";
    const failing = (n: number) => run({ ...many, ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${i}.test.ts > x`, "failed" as const])) });
    expect(baseScope(failing(20), known(many), [], true)).toHaveLength(20);
    expect(baseScope(failing(21), known(many), [], true)).toBeNull();
  });
});

// The Linux CI lane runs the unit tests in two parts (scripts/test-coverage.mjs).
// Every file has to be in exactly one, and one that measures time in the part
// without coverage.
import { describe, expect, it } from "vitest";
// @ts-expect-error — a plain .mjs script without type declarations
import { coverageRuns, measuresTime, timedTestFiles } from "../scripts/test-coverage.mjs";

describe("the two runs of test:coverage", () => {
  it.each([
    "const from = performance.now();",
    "const t = process.hrtime.bigint();",
    "expect(Date.now() - started).toBeLessThan(500);",
  ])("a file that says %s measures time", (text) => expect(measuresTime(text)).toBe(true));

  it.each([
    "const now = Date.now();",
    "const yesterday = Date.now() - 86_400_000;",
    "await new Promise((r) => setTimeout(r, 20));",
  ])("one that only says %s does not", (text) => expect(measuresTime(text)).toBe(false));

  it("finds the files whose time limits failed under coverage", () => {
    expect(timedTestFiles()).toEqual(expect.arrayContaining([
      "src/security/secrets/token-search.test.ts",
      "src/tool-execution/carried-file.test.ts",
      "src/tool-execution/restricted-call-gate.test.ts",
      "src/tool-execution/searched-inside.test.ts",
    ]));
  });

  it("leaves out of the first run exactly what the second one runs, and records coverage in the first only", () => {
    const [first, second] = coverageRuns(["src/a.test.ts", "test/b.test.ts"]);
    expect(first).toEqual(["run", "--coverage", "--exclude", "src/a.test.ts", "--exclude", "test/b.test.ts"]);
    expect(second).toEqual(["run", "src/a.test.ts", "test/b.test.ts"]);
  });
});

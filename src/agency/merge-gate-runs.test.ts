/**
 * The merge gate's runs (merge-gate-run.ts) and what it makes of a run that
 * could not be made: a real repository and worktrees, with the test runner
 * stood in for, so each case says what the runner reported.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Outcome = "passed" | "failed" | "skipped";
type Call = { command: string; cwd: string; timeoutMs: number };
type Answer = { status: "ok" | "error" | "timeout" | "blocked"; tests?: Record<string, Outcome>; waitMs?: number };

const { dataDir, runner } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return {
    dataDir: mkdtempSync(join(tmpdir(), "lax-merge-gate-runs-data-")),
    runner: { calls: [] as Call[], running: 0, mostAtOnce: 0, answer: (_call: Call): Answer => ({ status: "ok" }) },
  };
});
vi.mock("../lax-data-dir.js", async (orig) => ({ ...(await orig<object>()), getLaxDir: () => dataDir }));
// The runner: writes the report the case asks for where the command says to.
vi.mock("../tool-execution/harness-exec.js", () => ({
  executeHarnessCommand: async (req: Call) => {
    const { writeFileSync } = await import("node:fs");
    runner.calls.push({ command: req.command, cwd: req.cwd, timeoutMs: req.timeoutMs });
    runner.running++;
    runner.mostAtOnce = Math.max(runner.mostAtOnce, runner.running);
    try {
      const a = runner.answer(req);
      if (a.waitMs) await new Promise((r) => setTimeout(r, a.waitMs));
      const out = /--outputFile="([^"]+)"/.exec(req.command)?.[1];
      if (a.tests && out) {
        const byFile = new Map<string, Array<{ fullName: string; status: Outcome }>>();
        for (const [id, status] of Object.entries(a.tests)) {
          const [file, fullName] = id.split(" > ");
          byFile.set(file, [...(byFile.get(file) ?? []), { fullName, status }]);
        }
        writeFileSync(out, JSON.stringify({ testResults: [...byFile].map(([name, assertionResults]) => ({ name, status: "passed", assertionResults })) }));
      }
      return { ok: a.status === "ok", status: a.status, output: "" };
    } finally {
      runner.running--;
    }
  },
}));

import { filesOf, testFileOf, testPlanFor } from "./merge-gate-tests.js";
import { runLimitMs } from "./merge-gate-run.js";
import { gateCodeMerge } from "./merge-gate.js";
import { createWorktree, cleanupWorktree } from "./worktree-lifecycle.js";
import { REAL_PROCESS_TEST_TIMEOUT_MS } from "../real-process-tests.test-helper.js";

const MIN = 60_000;
const onBase = (call: Call) => /[\\/]base-[0-9a-f]{10}-/.test(call.cwd);
const install = (call: Call) => call.command.startsWith("npm ci");
/** A run given test files to run, not the whole suite. */
const filesGiven = (call: Call) => (call.command.split('--outputFile="')[1] ?? "").split('"')[1]?.trim() ?? "";
const ran = (tests: Record<string, Outcome>): Answer => ({ status: Object.values(tests).includes("failed") ? "error" : "ok", tests });
/** Each call as `base:` or `branch:` and the files it was given ("" for the whole suite, `npm ci` for an install). */
const sequence = () => runner.calls.map((c) => `${onBase(c) ? "base" : "branch"}:${install(c) ? "npm ci" : filesGiven(c)}`);

describe("a run's limit follows the suite", () => {
  it("is an hour for a suite never timed, twice its last run after that, and never over four hours", () => {
    expect(runLimitMs(0)).toBe(60 * MIN);
    // LAX's own suite: 24.5 and 29.3 minutes measured, against a fixed 30 before.
    expect(runLimitMs(29.3 * MIN)).toBe(60 * MIN);
    expect(runLimitMs(50 * MIN)).toBe(100 * MIN);
    expect(runLimitMs(10 * 60 * MIN)).toBe(4 * 60 * MIN);
  });
});

describe("running only the files that hold a failure", () => {
  it("reads the test file out of a result's id, and only a plain file name", () => {
    expect(testFileOf("src/a.test.ts > adds > two numbers")).toBe("src/a.test.ts");
    expect(testFileOf("packages/x/__tests__/b.test.ts (file)")).toBe("packages/x/__tests__/b.test.ts");
    expect(testFileOf("npm test (whole run)")).toBeNull();
    expect(testFileOf("pkg.module::test_name")).toBeNull();
    // A branch names its own test files: none of these reaches a shell line.
    expect(testFileOf("src/a b.test.ts > t")).toBeNull();
    expect(testFileOf("src/$(reboot).test.ts > t")).toBeNull();
    expect(testFileOf("src/a.test.ts;reboot > t")).toBeNull();
    expect(testFileOf("--config=evil.ts > t")).toBeNull();
  });

  it("gives vitest and jest the files, and leaves the whole-suite line as it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-mg-only-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "^4" } }));
      const vitest = testPlanFor(dir)!;
      expect(vitest.command("r")).toBe(`node_modules/.bin/vitest run --reporter=json --outputFile="r"`);
      expect(vitest.only!("r", ["src/a.test.ts", "test/b.test.ts"])).toBe(`node_modules/.bin/vitest run --reporter=json --outputFile="r" src/a.test.ts test/b.test.ts`);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { jest: "^29" } }));
      const jest = testPlanFor(dir)!;
      expect(jest.command("r")).toBe(`node_modules/.bin/jest --json --outputFile="r"`);
      expect(jest.only!("r", ["a.test.js"])).toBe(`node_modules/.bin/jest --json --outputFile="r" --runTestsByPath a.test.js`);
      expect(filesOf(["a.test.js > one", "a.test.js > two", "b.test.js (file)", "jest (exit code)"])).toEqual(["a.test.js", "b.test.js"]);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node check.js" } }));
      expect(testPlanFor(dir)!.only).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gateCodeMerge when a run is flaky, slow, or cannot be made", { timeout: REAL_PROCESS_TEST_TIMEOUT_MS }, () => {
  let repo: string;
  const g = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
  const agents: string[] = [];
  const ALL_PASS = { "src/a.test.ts > steady": "passed", "src/b.test.ts > under load": "passed" } as const;
  const B = "src/b.test.ts > under load";

  beforeEach(() => {
    runner.calls.length = 0;
    runner.mostAtOnce = 0;
    repo = mkdtempSync(join(tmpdir(), "lax-mg-runs-"));
    g(["init", "-q"]); g(["config", "user.email", "t@t"]); g(["config", "user.name", "t"]);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ devDependencies: { vitest: "^4" } }));
    // The test files the runner stands in for: the base runs a file only where it has it.
    mkdirSync(join(repo, "src")); mkdirSync(join(repo, "test"));
    for (const file of ["src/a.test.ts", "src/b.test.ts", "test/seam.test.ts"]) writeFileSync(join(repo, file), "");
    g(["add", "-A"]); g(["commit", "-qm", "base"]); g(["branch", "-M", "main"]);
  });
  afterEach(async () => {
    for (const id of agents.splice(0)) await cleanupWorktree(id);
    rmSync(repo, { recursive: true, force: true });
  });

  async function worker(file = "notes.md", edit?: (wt: string) => void): Promise<string> {
    const id = `mgr-${Math.random().toString(36).slice(2, 8)}`;
    agents.push(id);
    const wt = (await createWorktree(id, repo))!.path;
    writeFileSync(join(wt, file), "hi");
    edit?.(wt);
    return id;
  }

  describe("a test that fails only in the whole run", () => {
    // The reviewer's probe: the base passes the test in its whole run, the
    // branch fails it in its whole run, the file passes alone. Nothing here
    // measures load, so a branch that made the test slow, order-dependent or
    // port-sharing looks exactly like this.
    it("holds a branch for a test the base passes in its whole runs, though its file passes alone", async () => {
      runner.answer = (call) => {
        if (onBase(call)) return ran(ALL_PASS);
        return filesGiven(call) ? ran({ [B]: "passed" }) : ran({ ...ALL_PASS, [B]: "failed" });
      };
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, unchecked: true });
      expect(v?.merge === false && v.reason).toMatch(/1 test\(s\) passed in 2 whole run\(s\) of main, failed on this branch in both of its whole runs and passed there with their files run alone: .*nothing here tells which: src\/b\.test\.ts > under load\./);
      // The branch, the base (whole: the suite's first gate), the file alone, the branch whole again, then the base whole once more as the control.
      expect(sequence()).toEqual(["branch:", "base:", "branch:src/b.test.ts", "branch:", "base:"]);
    });

    it("merges when a second whole run of the branch passes the test: the same load, and it held", async () => {
      let branchWholeRuns = 0;
      runner.answer = (call) => {
        if (onBase(call)) return ran(ALL_PASS);
        if (filesGiven(call)) return ran({ [B]: "passed" });
        return ++branchWholeRuns === 1 ? ran({ ...ALL_PASS, [B]: "failed" }) : ran(ALL_PASS);
      };
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v?.merge && v.note).toMatch(/1 test\(s\) failed in one whole run of the branch, and passed in a second whole run and with their files run alone, so they are not counted: src\/b\.test\.ts > under load\./);
      expect(sequence()).toEqual(["branch:", "base:", "branch:src/b.test.ts", "branch:"]);
    });

    it("does not let that pass on to the next branch: the test still counts as passing on the base", async () => {
      runner.answer = (call) => {
        if (onBase(call)) return ran(ALL_PASS);
        return filesGiven(call) ? ran({ [B]: "passed" }) : ran({ ...ALL_PASS, [B]: "failed" });
      };
      expect(await gateCodeMerge(await worker("one.md"), null, "op-test")).toMatchObject({ merge: false, unchecked: true });
      runner.calls.length = 0;
      // The next branch breaks the same test for good.
      runner.answer = () => ran({ ...ALL_PASS, [B]: "failed" });
      const v = await gateCodeMerge(await worker("two.md"), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) not failing on main fail on this branch: src\/b\.test\.ts > under load/) });
      expect(v && "unchecked" in v).toBe(false);
      expect(sequence()).toEqual(["branch:", "branch:src/b.test.ts"]); // the base's two whole runs are kept
    });

    it("merges when the base itself fails the test in its whole run and passes it alone, and names it", async () => {
      runner.answer = (call) => (filesGiven(call) ? ran({ [B]: "passed" }) : ran({ ...ALL_PASS, [B]: "failed" }));
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v?.merge).toBe(true);
      expect(v?.merge && v.note).toMatch(/1 test\(s\) failed in the whole run and passed with their files run alone, as they do on main, so they are not counted: src\/b\.test\.ts > under load\./);
      expect(v?.merge && v.note).toMatch(/The whole suite ran on the branch \(under a minute\), and the whole suite on main \(under a minute\)\./);
      expect(sequence()).toEqual(["branch:", "base:", "base:src/b.test.ts", "branch:src/b.test.ts"]);
    });

    it("merges when the control run of the base shows the same failure under its own load", async () => {
      let baseWholeRuns = 0;
      runner.answer = (call) => {
        if (filesGiven(call)) return ran({ [B]: "passed" });
        if (onBase(call) && ++baseWholeRuns === 1) return ran(ALL_PASS);
        return ran({ ...ALL_PASS, [B]: "failed" });
      };
      const v = await gateCodeMerge(await worker("one.md"), null, "op-test");
      expect(v?.merge && v.note).toMatch(/as they do on main, so they are not counted: src\/b\.test\.ts > under load\./);
      expect(sequence()).toEqual(["branch:", "base:", "branch:src/b.test.ts", "branch:", "base:", "base:src/b.test.ts"]);
      // Kept with the base's results: the next branch needs no control run.
      runner.calls.length = 0;
      expect(await gateCodeMerge(await worker("two.md"), null, "op-test")).toMatchObject({ merge: true });
      expect(sequence()).toEqual(["branch:", "branch:src/b.test.ts"]);
    });

    it("counts a test of the branch's own that fails in the whole run, whatever it does alone", async () => {
      const mine = "src/new.test.ts > mine";
      runner.answer = (call) => {
        if (onBase(call)) return ran(ALL_PASS);
        return filesGiven(call) ? ran({ [mine]: "passed" }) : ran({ ...ALL_PASS, [mine]: "failed" });
      };
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) not failing on main fail on this branch: src\/new\.test\.ts > mine/) });
      expect(v && "unchecked" in v).toBe(false);
    });
  });

  it("keeps a branch whose test fails alone too, as a failure and not as unchecked", async () => {
    runner.answer = (call) => (onBase(call) ? ran(ALL_PASS) : ran({ ...ALL_PASS, [B]: "failed" }));
    const v = await gateCodeMerge(await worker(), null, "op-test");
    expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) not failing on main fail on this branch: src\/b\.test\.ts > under load/) });
    expect(v && "unchecked" in v).toBe(false);
  });

  it("lets the first run's failures stand when the second run cannot be made", async () => {
    runner.answer = (call) => {
      if (onBase(call)) return ran(ALL_PASS);
      return filesGiven(call) ? { status: "timeout" } : ran({ ...ALL_PASS, "src/a.test.ts > steady": "failed" });
    };
    const v = await gateCodeMerge(await worker(), null, "op-test");
    expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/fail on this branch: src\/a\.test\.ts > steady.*The second run that tells a real failure from a flaky one could not be made: vitest did not finish in 60 minutes\./) });
    expect(v && "unchecked" in v).toBe(false);
  });

  it("does not excuse a branch for a test the base failed only in its whole run", async () => {
    // On the base the test fails under the suite's load and passes alone; on
    // the branch it fails both ways. "Already failing on main" would merge it.
    runner.answer = (call) => {
      if (onBase(call)) return filesGiven(call) ? ran({ [B]: "passed" }) : ran({ ...ALL_PASS, [B]: "failed" });
      return filesGiven(call) ? ran({ [B]: "failed" }) : ran({ ...ALL_PASS, [B]: "failed" });
    };
    const v = await gateCodeMerge(await worker(), null, "op-test");
    expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) not failing on main fail on this branch: src\/b\.test\.ts > under load/) });
    expect(sequence()).toEqual(["branch:", "base:", "base:src/b.test.ts", "branch:src/b.test.ts"]);
  });

  it("still excuses a test that fails on the base with its file run alone", async () => {
    const broken = { ...ALL_PASS, [B]: "failed" } as const;
    runner.answer = (call) => (filesGiven(call) ? ran({ [B]: "failed" }) : ran(broken));
    const v = await gateCodeMerge(await worker(), null, "op-test");
    expect(v?.merge && v.note).toMatch(/1 passed, 1 failing here and on main alike, none newly failing/);
  });

  describe("a test whose name is not the same on every run", () => {
    // Two real runs of test/named-files-seam.test.ts named one test
    // `...seam-NwSexs...` and `...seam-zAhKpt...` (2026-12-13).
    let runs = 0;
    const SEAM = "test/seam.test.ts";
    const named = (extra: Record<string, Outcome> = {}): Answer => ran({ ...ALL_PASS, [`${SEAM} > first`]: "passed", [`${SEAM} > writes to tmp-${++runs}`]: "passed", [`${SEAM} > last`]: "passed", ...extra });
    beforeEach(() => { runs = 0; });

    it("is not read as a passing test gone: the base, run again, names it differently too", async () => {
      runner.answer = () => named();
      const v = await gateCodeMerge(await worker("one.md"), null, "op-test");
      expect(v?.merge && v.note).toMatch(/vitest: 5 passed, none newly failing/);
      // The file is run a second time on the base: two runs of the same code are the proof.
      expect(sequence()).toEqual(["branch:", "base:", `base:${SEAM}`]);
      // Kept with the base's results: the next branch is matched without that run.
      runner.calls.length = 0;
      expect(await gateCodeMerge(await worker("two.md"), null, "op-test")).toMatchObject({ merge: true });
      expect(sequence()).toEqual(["branch:"]);
    });

    it("has the next base run that file twice while its checkout is there", async () => {
      runner.answer = () => named();
      expect(await gateCodeMerge(await worker("one.md"), null, "op-test")).toMatchObject({ merge: true });
      writeFileSync(join(repo, "more.md"), "x"); g(["add", "-A"]); g(["commit", "-qm", "main moves"]);
      runner.calls.length = 0;
      expect(await gateCodeMerge(await worker("two.md"), null, "op-test")).toMatchObject({ merge: true });
      // The base runs only that file, whose names the suite's record has differing, and runs it twice.
      expect(sequence()).toEqual(["branch:", `base:${SEAM}`, `base:${SEAM}`]);
      expect(new Set(runner.calls.filter(onBase).map((c) => c.cwd)).size).toBe(1);
    });

    it("still holds the branch when that test fails on it", async () => {
      runner.answer = (call) => {
        if (onBase(call)) return named();
        return ran({ ...ALL_PASS, [`${SEAM} > first`]: "passed", [`${SEAM} > writes to tmp-${++runs}`]: "failed", [`${SEAM} > last`]: "passed" });
      };
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) not failing on main fail on this branch: test\/seam\.test\.ts > writes to tmp-/) });
      expect(v && "unchecked" in v).toBe(false);
    });

    it("still counts a test with a steady name that the branch removed from the same file", async () => {
      runner.answer = (call) => {
        if (onBase(call)) return named();
        return ran({ ...ALL_PASS, [`${SEAM} > first`]: "passed", [`${SEAM} > writes to tmp-${++runs}`]: "passed" });
      };
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) that pass on main are gone from this branch: test\/seam\.test\.ts > last/) });
      expect(v && "unchecked" in v).toBe(false);
    });

    it("keeps the branch unchecked when it has another number of tests where that one sits", async () => {
      // Two tests where the base has one, and no name says which is the base's.
      runner.answer = (call) => {
        if (onBase(call)) return named();
        return ran({ ...ALL_PASS, [`${SEAM} > first`]: "passed", [`${SEAM} > writes to tmp-${++runs}`]: "passed", [`${SEAM} > writes to tmp-${++runs}`]: "passed", [`${SEAM} > last`]: "passed" });
      };
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/1 test\(s\) of main have another name on every run, and this branch has a different number of tests where they sit/) });
    });

    it("takes the checkout's own folder out of a test's name, with no second run", async () => {
      // `it.each(files)` over absolute paths: the base's checkout and the branch's are different folders.
      runner.answer = (call) => ran({ ...ALL_PASS, [`test/each.test.ts > ${join(call.cwd, "src", "x.ts")} imports the predicate`]: "passed" });
      expect(await gateCodeMerge(await worker(), null, "op-test")).toMatchObject({ merge: true });
      expect(sequence()).toEqual(["branch:", "base:"]);
    });
  });

  describe("a passing test the branch no longer has", () => {
    it("is counted once the base, run again, gives it the same name", async () => {
      runner.answer = (call) => (onBase(call) ? ran(ALL_PASS) : ran({ [B]: "passed" }));
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) that pass on main are gone from this branch: src\/a\.test\.ts > steady/) });
      expect(v && "unchecked" in v).toBe(false);
      expect(sequence()).toEqual(["branch:", "base:", "base:src/a.test.ts"]);
    });

    it("is kept unchecked when the base cannot be run again to say whether its name is steady", async () => {
      let baseRuns = 0;
      runner.answer = (call) => {
        if (onBase(call)) return ++baseRuns === 1 ? ran(ALL_PASS) : { status: "timeout" };
        return ran({ [B]: "passed" });
      };
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/are not on this branch under the same name, and main could not be run a second time .*\(vitest did not finish in 60 minutes\): src\/a\.test\.ts > steady/) });
    });
  });

  describe("a passing test the branch skips", () => {
    const A = "src/a.test.ts > steady";

    it("holds the branch: a test that did not run says nothing", async () => {
      runner.answer = (call) => (onBase(call) ? ran(ALL_PASS) : ran({ ...ALL_PASS, [A]: "skipped" }));
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) that pass on main are skipped on this branch, so nothing says they still pass: src\/a\.test\.ts > steady/) });
      expect(v && "unchecked" in v).toBe(false);
      // The base's file again (does it still pass there?), then the branch's (is it still skipped?).
      expect(sequence()).toEqual(["branch:", "base:", "base:src/a.test.ts", "branch:src/a.test.ts"]);
    });

    it("does not hold it when the base, run again, skips the test too", async () => {
      let baseRuns = 0;
      runner.answer = (call) => {
        if (onBase(call) && ++baseRuns === 1) return ran(ALL_PASS);
        return ran({ ...ALL_PASS, [A]: "skipped" });
      };
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v?.merge && v.note).toMatch(/1 test\(s\) skipped on this branch did not pass when main was run again either, so they are not counted: src\/a\.test\.ts > steady\./);
    });
  });

  describe("a run's limit", () => {
    it("keeps a branch unchecked when the base's run hits it, and gives the base's next run twice as long", async () => {
      const id = await worker();
      runner.answer = (call) => (onBase(call) ? { status: "timeout" } : ran(ALL_PASS));
      expect(await gateCodeMerge(id, null, "op-test")).toEqual({
        merge: false, branch: `agent/${id}`, unchecked: true,
        reason: "the tests could not be run on main to compare against: vitest did not finish in 60 minutes; the next run gets 120",
      });
      // The branch's run, then the base's, cut off.
      expect(runner.calls.map((c) => c.timeoutMs)).toEqual([60 * MIN, 60 * MIN]);
      runner.answer = () => ran(ALL_PASS);
      expect(await gateCodeMerge(id, null, "op-test")).toMatchObject({ merge: true });
      expect(runner.calls.slice(2).map((c) => c.timeoutMs)).toEqual([120 * MIN, 120 * MIN]);
    });

    // Limits went 60, 120, 240 minutes after one branch hung, and the next
    // worker's gate, queued behind it, got 240.
    it("is not moved by a branch that hangs: the next worker's gate gets the limit the base earned", async () => {
      runner.answer = (call) => (onBase(call) ? ran(ALL_PASS) : { status: "timeout" });
      for (const file of ["one.md", "two.md", "three.md"]) {
        const v = await gateCodeMerge(await worker(file), null, "op-test");
        expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/could not be run on the branch, which its own change may have caused: vitest did not finish in 60 minutes$/) });
        expect(v && "unchecked" in v).toBe(false);
      }
      runner.answer = () => ran(ALL_PASS);
      expect(await gateCodeMerge(await worker("four.md"), null, "op-test")).toMatchObject({ merge: true });
      expect(runner.calls.map((c) => c.timeoutMs)).toEqual([60 * MIN, 60 * MIN, 60 * MIN, 60 * MIN, 60 * MIN]);
    });
  });

  it("keeps a branch unchecked when the runner writes no report on the base", async () => {
    runner.answer = (call) => (onBase(call) ? { status: "error" } : ran(ALL_PASS));
    expect(await gateCodeMerge(await worker(), null, "op-test")).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/could not be run on main.*vitest reported no tests/) });
  });

  it("counts it against the branch when its own run gives no results after the base's did", async () => {
    // A broken config or a crash writes no report; a hang runs into the limit.
    // Either may be the branch's doing, so neither reads as "nothing found wrong".
    for (const [status, why] of [["error", /vitest reported no tests/], ["timeout", /vitest did not finish in 60 minutes/]] as const) {
      runner.answer = (call) => (onBase(call) ? ran(ALL_PASS) : { status });
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/could not be run on the branch, which its own change may have caused: /) });
      expect(v?.merge === false && v.reason).toMatch(why);
      expect(v && "unchecked" in v).toBe(false);
    }
  });

  it("runs the branch once more when its run gave no results, and judges that run", async () => {
    let branchRuns = 0;
    runner.answer = (call) => (onBase(call) || ++branchRuns > 1 ? ran(ALL_PASS) : { status: "error" });
    expect(await gateCodeMerge(await worker(), null, "op-test")).toMatchObject({ merge: true });
    expect(sequence()).toEqual(["branch:", "branch:", "base:"]);
  });

  it("keeps a branch unchecked when its run never started: shell access is off", async () => {
    runner.answer = (call) => (onBase(call) ? ran(ALL_PASS) : { status: "blocked" });
    expect(await gateCodeMerge(await worker(), null, "op-test")).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/could not be run on the branch: shell access is off/) });
    expect(runner.calls.filter((c) => !onBase(c))).toHaveLength(1);
  });

  it("keeps a branch unchecked when its run was stopped part-way, which leaves no report", async () => {
    // The shell tool answers a stopped command with "Aborted", an error like any other.
    const stop = new AbortController();
    runner.answer = (call) => {
      if (onBase(call)) return ran(ALL_PASS);
      stop.abort();
      return { status: "error" };
    };
    const v = await gateCodeMerge(await worker(), null, "op-test", stop.signal);
    expect(v).toMatchObject({ merge: false, unchecked: true, reason: "the tests could not be run on the branch: the run was stopped before the tests finished" });
    expect(sequence()).toEqual(["branch:"]); // and the base is not run for a branch that has nothing to compare
  });

  it("keeps a branch unchecked in a project with no tests on the base either", async () => {
    g(["rm", "-q", "package.json"]); g(["commit", "-qm", "no tests"]);
    expect(await gateCodeMerge(await worker(), null, "op-test")).toMatchObject({ merge: false, unchecked: true, noTests: true, reason: expect.stringMatching(/no tests found.*nothing checked the change/) });
    expect(runner.calls).toHaveLength(0);
  });

  // A new project with its runner installed and no test written yet: the
  // branch's run gives nothing, and so does its base's. Faulted before the
  // base was read, every worker on such a project was reported failed (2026-12-22).
  it("keeps a branch unchecked, not faulted, when its runner gives no results on the base either", async () => {
    runner.answer = () => ({ status: "error" });
    const v = await gateCodeMerge(await worker(), null, "op-test");
    expect(v).toEqual({ merge: false, branch: expect.stringMatching(/^agent\//), unchecked: true, noTests: true, reason: "vitest gave no test results on this branch or on main, so nothing checked the change" });
    expect(sequence().filter((c) => !c.endsWith("npm ci"))).toEqual(["branch:", "branch:", "base:", "base:"]);
  });

  it("says a branch has no tests only on what its base's run showed: a base that could not be run leaves it unchecked for that", async () => {
    runner.answer = (call) => (onBase(call) ? { status: "timeout" } : { status: "error" });
    const v = await gateCodeMerge(await worker(), null, "op-test");
    expect(v).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/could not be run on main to compare against: vitest did not finish/) });
    expect(v && "noTests" in v).toBe(false);
  });

  it("does not read a branch's run cut off at the limit as a project with no tests", async () => {
    runner.answer = (call) => (onBase(call) ? { status: "error" } : { status: "timeout" });
    const v = await gateCodeMerge(await worker(), null, "op-test");
    expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/which its own change may have caused: vitest did not finish/) });
    expect(v && ("noTests" in v || "unchecked" in v)).toBe(false);
    expect(runner.calls.some(onBase)).toBe(false);
  });

  it("counts it against the branch when it has no tests and its base has them", async () => {
    runner.answer = () => ran(ALL_PASS);
    const v = await gateCodeMerge(await worker("notes.md", (wt) => rmSync(join(wt, "package.json"))), null, "op-test");
    expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/^main has vitest tests and this branch has none the harness can run: no tests found in the repository root/) });
    expect(v && "unchecked" in v).toBe(false);
    expect(runner.calls.every(onBase)).toBe(true); // the base's run alone: the branch has nothing to run
  });

  describe("a checkout whose dependencies are not its lockfile's", () => {
    const manifest = (extra: object = {}) => JSON.stringify({ devDependencies: { vitest: "^4" }, ...extra });
    beforeEach(() => {
      writeFileSync(join(repo, "package-lock.json"), JSON.stringify({ packages: {} }));
      g(["add", "-A"]); g(["commit", "-qm", "lockfile"]);
    });

    it("installs them on the branch before its tests run, as on the base", async () => {
      runner.answer = (call) => (install(call) ? { status: "ok" } : ran(ALL_PASS));
      expect(await gateCodeMerge(await worker(), null, "op-test")).toMatchObject({ merge: true });
      expect(sequence()).toEqual(["branch:npm ci", "branch:", "base:npm ci", "base:"]);
    });

    it("keeps the branch unchecked when the install fails and the branch changed neither manifest nor lockfile", async () => {
      runner.answer = (call) => (install(call) ? { status: onBase(call) ? "ok" : "error" } : ran(ALL_PASS));
      const v = await gateCodeMerge(await worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/this branch's dependencies could not be installed, though it changed neither package\.json nor the lockfile: npm ci failed: /) });
      expect(sequence()).toEqual(["branch:npm ci", "branch:npm ci"]); // tried twice, and no test run on half an install
    });

    it("counts a failed install against a branch that changed what is installed", async () => {
      runner.answer = (call) => (install(call) ? { status: onBase(call) ? "ok" : "error" } : ran(ALL_PASS));
      const v = await gateCodeMerge(await worker("notes.md", (wt) => writeFileSync(join(wt, "package.json"), manifest({ dependencies: { nope: "0.0.0" } }))), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/this branch's dependencies could not be installed after its change to package\.json: npm ci failed: /) });
      expect(v && "unchecked" in v).toBe(false);
    });

    it("keeps the branch unchecked when the install fails on the base", async () => {
      runner.answer = (call) => (install(call) ? { status: onBase(call) ? "error" : "ok" } : ran(ALL_PASS));
      expect(await gateCodeMerge(await worker(), null, "op-test")).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/could not be run on main to compare against: npm ci failed on the base: /) });
      expect(sequence()).toEqual(["branch:npm ci", "branch:", "base:npm ci", "base:npm ci"]);
    });
  });

  describe("the base runs only where the branch's results can differ", () => {
    const A = "src/a.test.ts > steady";
    /** The runner as it is: a run given files reports only theirs. */
    const answer = (tests: Record<string, Outcome>) => (call: Call): Answer => {
      const files = filesGiven(call).split(" ").filter(Boolean);
      return ran(files.length ? Object.fromEntries(Object.entries(tests).filter(([id]) => files.includes(id.split(" > ")[0]))) : tests);
    };
    /** A first gate, which runs the base whole and keeps the suite's tests, then main moves on. */
    async function firstGateThenMainMoves(): Promise<void> {
      runner.answer = answer(ALL_PASS);
      expect(await gateCodeMerge(await worker("one.md"), null, "op-test")).toMatchObject({ merge: true });
      expect(sequence()).toEqual(["branch:", "base:"]);
      writeFileSync(join(repo, "more.md"), "x"); g(["add", "-A"]); g(["commit", "-qm", "main moves"]);
      runner.calls.length = 0;
    }

    it("does not run the base at all for a branch on which every test passed and none is missing", async () => {
      await firstGateThenMainMoves();
      const v = await gateCodeMerge(await worker("two.md"), null, "op-test");
      expect(v?.merge && v.note).toMatch(/vitest: 2 passed, none newly failing/);
      expect(v?.merge && v.note).toMatch(/every test passed there and none of main's is missing, so main needed no run\./);
      expect(sequence()).toEqual(["branch:"]);
    });

    it("runs only a failing test's file on the base, and holds the branch when it fails alone too", async () => {
      await firstGateThenMainMoves();
      runner.answer = (call) => (onBase(call) ? answer(ALL_PASS)(call) : answer({ ...ALL_PASS, [B]: "failed" })(call));
      const v = await gateCodeMerge(await worker("two.md"), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) not failing on main fail on this branch: src\/b\.test\.ts > under load \(vitest: 1 passed\)/) });
      expect(sequence()).toEqual(["branch:", "base:src/b.test.ts", "branch:src/b.test.ts"]);
    });

    it("excuses a test failing on main too, from that file's run on the base alone", async () => {
      await firstGateThenMainMoves();
      runner.answer = answer({ ...ALL_PASS, [B]: "failed" });
      const v = await gateCodeMerge(await worker("two.md"), null, "op-test");
      expect(v?.merge && v.note).toMatch(/1 passed, 1 failing here and on main alike, none newly failing/);
      expect(v?.merge && v.note).toMatch(/and the 1 test file\(s\) where the two could differ on main/);
      expect(sequence()).toEqual(["branch:", "base:src/b.test.ts"]);
    });

    it("still finds a passing test the branch no longer has, in a file it did not change", async () => {
      await firstGateThenMainMoves();
      runner.answer = (call) => (onBase(call) ? answer(ALL_PASS)(call) : answer({ [B]: "passed" })(call));
      const v = await gateCodeMerge(await worker("two.md"), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) that pass on main are gone from this branch: src\/a\.test\.ts > steady/) });
      // Its file on the base, then once more there, which shows its name is steady.
      expect(sequence()).toEqual(["branch:", "base:src/a.test.ts", "base:src/a.test.ts"]);
    });

    it("runs a test file the branch changed on the base, though all its tests pass", async () => {
      await firstGateThenMainMoves();
      expect(await gateCodeMerge(await worker("src/a.test.ts"), null, "op-test")).toMatchObject({ merge: true });
      expect(sequence()).toEqual(["branch:", "base:src/a.test.ts"]);
    });

    it("runs the base whole first for a test the suite's base has failed under load before", async () => {
      // The first gate's base fails B in its whole run and passes it alone.
      runner.answer = (call) => (filesGiven(call) ? ran({ [B]: "passed" }) : ran({ ...ALL_PASS, [B]: "failed" }));
      expect(await gateCodeMerge(await worker("one.md"), null, "op-test")).toMatchObject({ merge: true });
      writeFileSync(join(repo, "more.md"), "x"); g(["add", "-A"]); g(["commit", "-qm", "main moves"]);
      runner.calls.length = 0;
      const v = await gateCodeMerge(await worker("two.md"), null, "op-test");
      expect(v?.merge && v.note).toMatch(/as they do on main, so they are not counted: src\/b\.test\.ts > under load\./);
      // No second whole run of the branch: the base's control settles it.
      expect(sequence()).toEqual(["branch:", "base:src/b.test.ts", "branch:src/b.test.ts", "base:", "base:src/b.test.ts"]);
    });
  });

  it("runs one suite at a time when two workers' gates run together", async () => {
    runner.answer = () => ({ ...ran(ALL_PASS), waitMs: 40 });
    const verdicts = await Promise.all([gateCodeMerge(await worker("one.md"), null, "op-a"), gateCodeMerge(await worker("two.md"), null, "op-b")]);
    expect(verdicts.map((v) => v?.merge)).toEqual([true, true]);
    expect(runner.calls).toHaveLength(3); // the base once, then each branch
    expect(runner.mostAtOnce).toBe(1);
  });
});

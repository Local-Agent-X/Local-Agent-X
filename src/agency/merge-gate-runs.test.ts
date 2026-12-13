/**
 * The merge gate's runs (merge-gate-run.ts) and what it makes of a run that
 * could not be made: a real repository and worktrees, with the test runner
 * stood in for, so each case says what the runner reported.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Outcome = "passed" | "failed";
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

import { filesHolding, testFileOf, testPlanFor } from "./merge-gate-tests.js";
import { runLimitMs } from "./merge-gate-run.js";
import { gateCodeMerge } from "./merge-gate.js";
import { createWorktree, cleanupWorktree } from "./worktree-lifecycle.js";
import { REAL_PROCESS_TEST_TIMEOUT_MS } from "../real-process-tests.test-helper.js";

const MIN = 60_000;
const onBase = (call: Call) => /[\\/]base-[0-9a-f]{10}-/.test(call.cwd);
/** A run given test files to run, not the whole suite. */
const filesGiven = (call: Call) => call.command.split('--outputFile="')[1].split('"')[1].trim();
const ran = (tests: Record<string, Outcome>): Answer => ({ status: Object.values(tests).includes("failed") ? "error" : "ok", tests });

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
      expect(filesHolding(["a.test.js > one", "a.test.js > two", "b.test.js (file)"], jest)).toEqual(["a.test.js", "b.test.js"]);
      // One id that names no file, or more files than one line holds: the whole suite instead.
      expect(filesHolding(["a.test.js > one", "jest (exit code)"], jest)).toBeNull();
      expect(filesHolding(Array.from({ length: 21 }, (_, i) => `t${i}.test.js > t`), jest)).toBeNull();
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node check.js" } }));
      const npmTest = testPlanFor(dir)!;
      expect(npmTest.only).toBeUndefined();
      expect(filesHolding(["a.test.js > one"], npmTest)).toBeNull();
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

  beforeEach(() => {
    runner.calls.length = 0;
    runner.mostAtOnce = 0;
    repo = mkdtempSync(join(tmpdir(), "lax-mg-runs-"));
    g(["init", "-q"]); g(["config", "user.email", "t@t"]); g(["config", "user.name", "t"]);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ devDependencies: { vitest: "^4" } }));
    g(["add", "-A"]); g(["commit", "-qm", "base"]); g(["branch", "-M", "main"]);
  });
  afterEach(() => {
    for (const id of agents.splice(0)) cleanupWorktree(id);
    rmSync(repo, { recursive: true, force: true });
  });

  function worker(file = "notes.md", edit?: (wt: string) => void): string {
    const id = `mgr-${Math.random().toString(36).slice(2, 8)}`;
    agents.push(id);
    const wt = createWorktree(id, repo)!.path;
    writeFileSync(join(wt, file), "hi");
    edit?.(wt);
    return id;
  }

  it("merges when a test fails in the whole run and passes with its file run alone, and names it", async () => {
    runner.answer = (call) => {
      if (onBase(call)) return ran(ALL_PASS);
      return filesGiven(call) ? ran({ "src/b.test.ts > under load": "passed" }) : ran({ ...ALL_PASS, "src/b.test.ts > under load": "failed" });
    };
    const v = await gateCodeMerge(worker(), null, "op-test");
    expect(v?.merge).toBe(true);
    expect(v?.merge && v.note).toMatch(/1 test\(s\) failed in the whole run and passed when their files were run alone, so they are not counted: src\/b\.test\.ts > under load\./);
    expect(v?.merge && v.note).toMatch(/The whole suite ran on main \(under a minute\) and on the branch \(under a minute\)\./);
    // The base, the branch, then the one file: not the whole suite a third time.
    expect(runner.calls.map(filesGiven)).toEqual(["", "", "src/b.test.ts"]);
  });

  it("keeps a branch whose test fails alone too, as a failure and not as unchecked", async () => {
    runner.answer = (call) => (onBase(call) ? ran(ALL_PASS) : ran({ ...ALL_PASS, "src/b.test.ts > under load": "failed" }));
    const v = await gateCodeMerge(worker(), null, "op-test");
    expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) not failing on main fail on this branch: src\/b\.test\.ts > under load/) });
    expect(v && "unchecked" in v).toBe(false);
  });

  it("lets the first run's failures stand when the second run cannot be made", async () => {
    runner.answer = (call) => {
      if (onBase(call)) return ran(ALL_PASS);
      return filesGiven(call) ? { status: "timeout" } : ran({ ...ALL_PASS, "src/a.test.ts > steady": "failed" });
    };
    const v = await gateCodeMerge(worker(), null, "op-test");
    expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/fail on this branch: src\/a\.test\.ts > steady.*The second run that tells a real failure from a flaky one could not be made: vitest did not finish in 60 minutes\./) });
    expect(v && "unchecked" in v).toBe(false);
  });

  it("does not excuse a branch for a test the base failed only in its whole run", async () => {
    // On the base the test fails under the suite's load and passes alone; on
    // the branch it fails both ways. "Already failing on main" would merge it.
    runner.answer = (call) => {
      if (onBase(call)) return filesGiven(call) ? ran({ "src/b.test.ts > under load": "passed" }) : ran({ ...ALL_PASS, "src/b.test.ts > under load": "failed" });
      return filesGiven(call) ? ran({ "src/b.test.ts > under load": "failed" }) : ran({ ...ALL_PASS, "src/b.test.ts > under load": "failed" });
    };
    const v = await gateCodeMerge(worker(), null, "op-test");
    expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/1 test\(s\) not failing on main fail on this branch: src\/b\.test\.ts > under load/) });
    expect(runner.calls.map((c) => `${onBase(c) ? "base" : "branch"}:${filesGiven(c)}`)).toEqual(["base:", "base:src/b.test.ts", "branch:", "branch:src/b.test.ts"]);
  });

  it("still excuses a test that fails on the base with its file run alone", async () => {
    const broken = { ...ALL_PASS, "src/b.test.ts > under load": "failed" } as const;
    runner.answer = (call) => (filesGiven(call) ? ran({ "src/b.test.ts > under load": "failed" }) : ran(broken));
    const v = await gateCodeMerge(worker(), null, "op-test");
    expect(v?.merge && v.note).toMatch(/1 passed, 1 failing here and on main alike, none newly failing/);
  });

  it("keeps a branch unchecked when a run hits its limit, and gives the next run twice as long", async () => {
    const id = worker();
    runner.answer = (call) => (onBase(call) ? { status: "timeout" } : ran(ALL_PASS));
    expect(await gateCodeMerge(id, null, "op-test")).toEqual({
      merge: false, branch: `agent/${id}`, unchecked: true,
      reason: "the tests could not be run on main to compare against: vitest did not finish in 60 minutes; the next run gets 120",
    });
    expect(runner.calls.map((c) => c.timeoutMs)).toEqual([60 * MIN]);
    runner.answer = () => ran(ALL_PASS);
    expect(await gateCodeMerge(id, null, "op-test")).toMatchObject({ merge: true });
    expect(runner.calls[1].timeoutMs).toBe(120 * MIN);
  });

  it("keeps a branch unchecked when the runner writes no report on the base", async () => {
    runner.answer = (call) => (onBase(call) ? { status: "error" } : ran(ALL_PASS));
    expect(await gateCodeMerge(worker(), null, "op-test")).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/could not be run on main.*vitest reported no tests/) });
  });

  it("counts it against the branch when its own run gives no results after the base's did", async () => {
    // A broken config or a crash writes no report; a hang runs into the limit.
    // Either may be the branch's doing, so neither reads as "nothing found wrong".
    for (const [status, why] of [["error", /vitest reported no tests/], ["timeout", /vitest did not finish in 60 minutes/]] as const) {
      runner.answer = (call) => (onBase(call) ? ran(ALL_PASS) : { status });
      const v = await gateCodeMerge(worker(), null, "op-test");
      expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/could not be run on the branch, which its own change may have caused: /) });
      expect(v?.merge === false && v.reason).toMatch(why);
      expect(v && "unchecked" in v).toBe(false);
    }
  });

  it("keeps a branch unchecked when its run never started: shell access is off", async () => {
    runner.answer = (call) => (onBase(call) ? ran(ALL_PASS) : { status: "blocked" });
    expect(await gateCodeMerge(worker(), null, "op-test")).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/could not be run on the branch: shell access is off/) });
    expect(runner.calls.filter((c) => !onBase(c))).toHaveLength(1);
  });

  it("keeps a branch unchecked in a project with no tests on the base either", async () => {
    g(["rm", "-q", "package.json"]); g(["commit", "-qm", "no tests"]);
    expect(await gateCodeMerge(worker(), null, "op-test")).toMatchObject({ merge: false, unchecked: true, reason: expect.stringMatching(/no tests found.*nothing checked the change/) });
    expect(runner.calls).toHaveLength(0);
  });

  it("counts it against the branch when it has no tests and its base has them", async () => {
    runner.answer = () => ran(ALL_PASS);
    const v = await gateCodeMerge(worker("notes.md", (wt) => rmSync(join(wt, "package.json"))), null, "op-test");
    expect(v).toMatchObject({ merge: false, reason: expect.stringMatching(/^main has vitest tests and this branch has none the harness can run: no tests found in the repository root/) });
    expect(v && "unchecked" in v).toBe(false);
    expect(runner.calls.every(onBase)).toBe(true); // the base's run alone: the branch has nothing to run
  });

  it("runs one suite at a time when two workers' gates run together", async () => {
    runner.answer = () => ({ ...ran(ALL_PASS), waitMs: 40 });
    const verdicts = await Promise.all([gateCodeMerge(worker("one.md"), null, "op-a"), gateCodeMerge(worker("two.md"), null, "op-b")]);
    expect(verdicts.map((v) => v?.merge)).toEqual([true, true]);
    expect(runner.calls).toHaveLength(3); // the base once, then each branch
    expect(runner.mostAtOnce).toBe(1);
  });
});

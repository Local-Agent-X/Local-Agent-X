/**
 * The code worker's merge gate (docs/proposals/harness-worker-kinds.md,
 * decision 1): the harness's own test run, compared with the base, decides
 * whether a branch merges.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { dataDir, commands } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return { dataDir: mkdtempSync(join(tmpdir(), "lax-merge-gate-data-")), commands: [] as string[] };
});
vi.mock("../lax-data-dir.js", async (orig) => ({ ...(await orig<object>()), getLaxDir: () => dataDir }));
// The harness seam runs the shell tool; here a plain shell stands in for it.
vi.mock("../tool-execution/harness-exec.js", () => ({
  executeHarnessCommand: async (req: { command: string; cwd: string }) => {
    commands.push(req.command);
    try {
      execSync(req.command, { cwd: req.cwd, stdio: "ignore" });
      return { ok: true, status: "ok", exitCode: 0, output: "" };
    } catch {
      return { ok: false, status: "error", exitCode: 1, output: "" };
    }
  },
}));

import { compareRuns, parseCargoTest, parseGoTestJson, parseJestJson, parseJunitXml, testPlanFor } from "./merge-gate-tests.js";
import { gateCodeMerge, verdictOf } from "./merge-gate.js";
import { createWorktree, cleanupWorktree } from "./worktree-lifecycle.js";
import { REAL_PROCESS_TEST_TIMEOUT_MS } from "../real-process-tests.test-helper.js";

const m = (entries: Array<[string, "passed" | "failed" | "skipped"]>) => new Map(entries);

describe("comparing the branch's tests with the base's", () => {
  it("excuses only a test already failing on the base", () => {
    const c = compareRuns(
      m([["a", "passed"], ["b", "failed"], ["c", "passed"], ["d", "skipped"], ["gone", "passed"]]),
      m([["a", "passed"], ["b", "failed"], ["c", "failed"], ["d", "failed"], ["new", "failed"], ["new2", "passed"]]),
    );
    expect(c.newlyFailing.sort()).toEqual(["c", "d", "new"]);
    expect(c.alreadyFailing).toBe(1);
    expect(c.gone).toEqual(["gone"]);
    expect(c.added).toBe(2);
  });

  it("keeps a branch that removed a passing test, and merges one that broke nothing", () => {
    const gone = verdictOf(compareRuns(m([["t1", "passed"]]), m([])), "vitest", "main", "agent/x");
    expect(gone).toMatchObject({ merge: false, branch: "agent/x" });
    expect(gone.merge === false && gone.reason).toMatch(/pass on main are gone from this branch: t1/);
    const ok = verdictOf(compareRuns(m([["t1", "passed"], ["t2", "failed"]]), m([["t1", "passed"], ["t2", "failed"]])), "vitest", "main", "agent/x");
    expect(ok.merge).toBe(true);
    expect(ok.merge && ok.note).toMatch(/1 passed, 1 failing here and on main alike.*Not checked/);
  });
});

describe("reading each runner's results", () => {
  it("vitest/jest json, with a file that failed to load counted as a failure", () => {
    const r = parseJestJson(JSON.stringify({ testResults: [
      { name: "/p/src/a.test.ts", status: "passed", assertionResults: [{ fullName: "adds", status: "passed" }, { fullName: "skips", status: "pending" }] },
      { name: "/p/src/b.test.ts", status: "failed", assertionResults: [] },
    ] }), "/p");
    expect([...r]).toEqual([["src/a.test.ts > adds", "passed"], ["src/a.test.ts > skips", "skipped"], ["src/b.test.ts (file)", "failed"]]);
  });

  it("junit xml, go test -json and cargo test", () => {
    expect([...parseJunitXml(`<testcase classname="m" name="ok"/><testcase classname="m" name="bad"><failure/></testcase><testcase classname="m" name="s"><skipped/></testcase>`)])
      .toEqual([["m::ok", "passed"], ["m::bad", "failed"], ["m::s", "skipped"]]);
    expect([...parseGoTestJson(`{"Action":"pass","Package":"x","Test":"TestA"}\n{"Action":"fail","Package":"y"}\nnoise`)])
      .toEqual([["x/TestA", "passed"], ["y (package)", "failed"]]);
    expect([...parseCargoTest("test a::b ... ok\ntest a::c ... FAILED\n")]).toEqual([["a::b", "passed"], ["a::c", "failed"]]);
    expect([...parseCargoTest("error[E0425]: cannot find value")]).toEqual([["cargo (does not compile)", "failed"]]);
  });

  it("finds no tests in a project with none, and none in npm's placeholder script", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-mg-plan-"));
    expect(testPlanFor(dir)).toBeNull();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } }));
    expect(testPlanFor(dir)).toBeNull();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "^3" } }));
    expect(testPlanFor(dir)?.runner).toBe("vitest");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("gateCodeMerge on a real repository", { timeout: REAL_PROCESS_TEST_TIMEOUT_MS }, () => {
  let repo: string;
  const g = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
  const agents: string[] = [];

  beforeEach(() => {
    commands.length = 0;
    repo = mkdtempSync(join(tmpdir(), "lax-mg-repo-"));
    g(["init", "-q"]); g(["config", "user.email", "t@t"]); g(["config", "user.name", "t"]);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node check.js" } }));
    writeFileSync(join(repo, "value.txt"), "1");
    writeFileSync(join(repo, "check.js"), `process.exit(require("fs").readFileSync("value.txt","utf8").trim()==="1"?0:1)`);
    g(["add", "-A"]); g(["commit", "-qm", "base"]); g(["branch", "-M", "main"]);
  });
  afterEach(async () => {
    for (const id of agents.splice(0)) await cleanupWorktree(id);
    rmSync(repo, { recursive: true, force: true });
  });

  async function worker(edit: (wt: string) => void): Promise<string> {
    const id = `mg-${Math.random().toString(36).slice(2, 8)}`;
    agents.push(id);
    const wt = (await createWorktree(id, repo))!;
    edit(wt.path);
    return id;
  }

  it("keeps a branch that breaks a test the base passes, and never touches main", async () => {
    const before = g(["rev-parse", "main"]);
    const id = await worker((wt) => writeFileSync(join(wt, "value.txt"), "2"));
    const v = await gateCodeMerge(id, null, "op-test");
    expect(v).toMatchObject({ merge: false, branch: `agent/${id}` });
    expect(v?.merge === false && v.reason).toMatch(/npm test \(whole run\)/);
    expect(g(["rev-parse", "main"])).toBe(before);
  });

  it("lets a branch that breaks nothing through, running the base's tests once per commit", async () => {
    const first = await worker((wt) => writeFileSync(join(wt, "notes.md"), "hi"));
    expect(await gateCodeMerge(first, null, "op-test")).toMatchObject({ merge: true });
    const second = await worker((wt) => writeFileSync(join(wt, "more.md"), "hi"));
    commands.length = 0;
    expect(await gateCodeMerge(second, null, "op-test")).toMatchObject({ merge: true });
    expect(commands).toHaveLength(1); // the branch's run; the base's came from the first
  });

  it("keeps a branch in a project with no tests: nothing checked it", async () => {
    g(["rm", "-q", "package.json"]); g(["commit", "-qm", "no tests"]);
    const id = await worker((wt) => writeFileSync(join(wt, "x.txt"), "x"));
    const v = await gateCodeMerge(id, null, "op-test");
    expect(v?.merge === false && v.reason).toMatch(/no tests found/);
  });

  it("has nothing to judge when the worker changed nothing", async () => {
    const id = await worker(() => {});
    expect(await gateCodeMerge(id, null, "op-test")).toBeNull();
  });
});

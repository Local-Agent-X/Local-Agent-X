// Where a build started, which its finish checks attack the change since
// (finish-gates/breakers.ts). PC Lights' one-chunk probe (2026-12-06) had five
// agents attack the whole dashboard an earlier build had already checked.
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStartSha } from "./manager.js";
import { makeInitial, type OrchestratorState } from "./state.js";

let dir: string;
const g = (...args: string[]): string => execFileSync("git", args, { cwd: dir, encoding: "utf-8" }).trim();
const PLAN = "spec/plan.md";
const earlier = (over: Partial<OrchestratorState>): OrchestratorState => ({
  ...makeInitial({ opId: "op_a", sessionId: "s", projectDir: dir, planPath: PLAN, totalChunks: 2, startingChunk: 1 }),
  ...over,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-build-start-"));
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "T");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const commit = (name: string): string => {
  writeFileSync(join(dir, name), name);
  g("add", "-A");
  g("commit", "-qm", name);
  return g("rev-parse", "HEAD");
};

describe("buildStartSha", () => {
  it("a new build starts from the project's current commit", () => {
    const head = commit("app.ts");
    expect(buildStartSha(dir, PLAN, null)).toBe(head);
    expect(buildStartSha(dir, PLAN, earlier({ phase: "complete", startSha: "old" }))).toBe(head);
    expect(buildStartSha(dir, "spec/other.md", earlier({ phase: "halted", startSha: "old" }))).toBe(head);
  });

  it("a run going on with an unfinished build's plan keeps where that build started", () => {
    const start = commit("app.ts");
    commit("chunk-1.ts");
    for (const phase of ["halted", "paused", "running"] as const) {
      expect(buildStartSha(dir, PLAN, earlier({ phase, startSha: start }))).toBe(start);
    }
  });

  it("an unfinished build saved before starts were kept, or a project with no commit, attacks the whole app", () => {
    commit("app.ts");
    expect(buildStartSha(dir, PLAN, earlier({ phase: "halted" }))).toBeUndefined();
    const empty = mkdtempSync(join(tmpdir(), "lax-build-start-empty-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: empty });
      expect(buildStartSha(empty, PLAN, null)).toBeUndefined();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("the start is kept in the run's state", () => {
    expect(makeInitial({ opId: "op_b", sessionId: "s", projectDir: dir, planPath: PLAN, totalChunks: 1, startingChunk: 1, startSha: "abc" }).startSha).toBe("abc");
    expect(makeInitial({ opId: "op_b", sessionId: "s", projectDir: dir, planPath: PLAN, totalChunks: 1, startingChunk: 1 })).not.toHaveProperty("startSha");
  });
});

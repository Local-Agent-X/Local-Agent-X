import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { keepUnfinishedWork } from "./handler-events.js";
import { createWorktree } from "../agency/worktree-lifecycle.js";
import { activeWorktrees } from "../agency/worktree-core.js";

// A cancelled worker's half-done edits merged into the base like a finished
// worker's (2026-12-13). A run that did not finish keeps everything on its
// branch for a new worker to carry on, and the base is untouched.
describe("a worker run that did not finish", () => {
  it("is not merged: its edits are committed on its kept branch and the result says how to carry it on", async () => {
    const repo = mkdtempSync(join(tmpdir(), "lax-unfinished-"));
    const g = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
    const prevCwd = process.cwd();
    const id = "field-agent-unfinished";
    try {
      g(["init", "-q"]); g(["config", "user.email", "t@t"]); g(["config", "user.name", "t"]);
      writeFileSync(join(repo, "base.txt"), "base"); g(["add", "-A"]); g(["commit", "-qm", "base"]); g(["branch", "-M", "main"]);
      const base = g(["rev-parse", "main"]);
      process.chdir(repo);
      const wt = await createWorktree(id);
      writeFileSync(join(wt!.path, "half.txt"), "half done");
      const back = await keepUnfinishedWork(id, "the run was cancelled");
      expect(g(["rev-parse", "main"])).toBe(base);
      expect(g(["ls-tree", "--name-only", `agent/${id}`]).split("\n")).toContain("half.txt");
      expect(back.branchNote).toContain("Not merged: the run was cancelled");
      expect(back.branchNote).toContain(`continue_branch "agent/${id}"`);
    } finally {
      process.chdir(prevCwd);
      activeWorktrees.delete(id);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

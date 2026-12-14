/**
 * Worktree changes to one repository run one at a time, so two workers
 * finishing at once cannot both merge from the same old tip of the base.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { dataDir } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return { dataDir: mkdtempSync(join(tmpdir(), "lax-repo-queue-data-")) };
});
vi.mock("../lax-data-dir.js", async (orig) => ({ ...(await orig<object>()), getLaxDir: () => dataDir }));

import { oneGitChangeAtATime } from "./repo-git-queue.js";
import { cleanupWorktree, createWorktree, mergeWorktree } from "./worktree-lifecycle.js";

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("oneGitChangeAtATime", () => {
  it("runs changes to one repository in order, and a failure does not hold up the next", async () => {
    const order: string[] = [];
    const first = oneGitChangeAtATime("/r/one", async () => { await tick(); order.push("a"); throw new Error("a failed"); });
    const second = oneGitChangeAtATime("/r/one", async () => { order.push("b"); return 2; });
    await expect(first).rejects.toThrow("a failed");
    await expect(second).resolves.toBe(2);
    expect(order).toEqual(["a", "b"]);
  });

  it("lets different repositories run side by side", async () => {
    const order: string[] = [];
    const slow = oneGitChangeAtATime("/r/slow", async () => { await tick(); order.push("slow"); });
    const fast = oneGitChangeAtATime("/r/fast", async () => { order.push("fast"); });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["fast", "slow"]);
  });
});

describe("two workers merging at once", () => {
  let repo = "";
  afterEach(() => { if (repo) rmSync(repo, { recursive: true, force: true }); });

  it("both land: the second merge starts from the first one's result", async () => {
    repo = mkdtempSync(join(tmpdir(), "lax-repo-queue-"));
    const g = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    g("init", "-q", "-b", "main");
    g("config", "user.name", "t"); g("config", "user.email", "t@t"); g("config", "core.autocrlf", "false");
    writeFileSync(join(repo, "base.txt"), "base\n");
    g("add", "-A"); g("commit", "-q", "-m", "base");
    const ids = [1, 2].map((n) => `rq-${n}-${Math.random().toString(36).slice(2, 8)}`);
    const made = await Promise.all(ids.map((id) => createWorktree(id, repo)));
    made.forEach((wt, i) => writeFileSync(join(wt!.path, `w${i}.txt`), `worker ${i}\n`));
    // Off the base branch, so each merge advances main with update-ref: the
    // step that dropped the first merge when both read the same old tip.
    g("checkout", "-q", "--detach");
    try {
      const results = await Promise.all(ids.map((id) => mergeWorktree(id)));
      expect(results.map((r) => r.merged)).toEqual([true, true]);
      const onMain = g("ls-tree", "--name-only", "main").split("\n").sort();
      expect(onMain).toEqual(["base.txt", "w0.txt", "w1.txt"]);
    } finally {
      for (const id of ids) await cleanupWorktree(id);
    }
  }, 60_000);
});

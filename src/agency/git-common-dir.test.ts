import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commonGitDirFromFiles } from "./git-common-dir.js";

describe("the common git dir, read from the files git reads", () => {
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
  const same = (a: string | null, b: string) => expect(a && realpathSync.native(a).toLowerCase()).toBe(realpathSync.native(b).toLowerCase());

  it("answers as git does for a main checkout and for a linked worktree, without starting git", () => {
    const root = mkdtempSync(join(tmpdir(), "lax-common-dir-"));
    roots.push(root);
    const repo = join(root, "repo");
    mkdirSync(repo);
    g(repo, "init", "-q"); g(repo, "config", "user.email", "t@t"); g(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "a.txt"), "a"); g(repo, "add", "-A"); g(repo, "commit", "-qm", "a");
    const linked = join(root, "linked");
    g(repo, "worktree", "add", "-q", linked);
    for (const dir of [repo, linked]) same(commonGitDirFromFiles(dir), g(dir, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  });

  it("leaves to git what the files cannot settle: a path below the root, GIT_DIR set", () => {
    const root = mkdtempSync(join(tmpdir(), "lax-common-dir-"));
    roots.push(root);
    g(root, "init", "-q");
    mkdirSync(join(root, "sub"));
    expect(commonGitDirFromFiles(join(root, "sub"))).toBeNull();
    const prev = process.env.GIT_DIR;
    process.env.GIT_DIR = join(root, ".git");
    try { expect(commonGitDirFromFiles(root)).toBeNull(); } finally {
      if (prev === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prev;
    }
  });
});

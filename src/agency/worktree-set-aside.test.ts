// Removing a build's copy held the server for 4 to 7 seconds each time a chunk
// landed: `git worktree remove` deleted every file before cleanupWorktree
// returned (desktop log, 2026-11-26 and 27). The folder is now moved aside and
// its files deleted after the call returns.
import { afterEach, describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { activeWorktrees } from "./worktree-core.js";
import { cleanupWorktree, createNamedWorktree } from "./worktree-lifecycle.js";
import { reapWorktreeRemnants } from "./worktree-boot-sweep.js";
import { removeWorktreeFolder } from "./worktree-leftovers.js";
import { _setAsideDeleterForTest, removeWorktreeAside, SET_ASIDE_PREFIX, setAsideFoldersDeleted } from "./worktree-set-aside.js";

function initRepo(): { repo: string; g: (args: string[], cwd?: string) => string } {
  const repo = mkdtempSync(join(tmpdir(), "lax-wt-aside-"));
  const g = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t"]);
  g(["config", "user.name", "t"]);
  writeFileSync(join(repo, "base.txt"), "base");
  g(["add", "-A"]);
  g(["commit", "-qm", "base"]);
  g(["branch", "-M", "main"]);
  return { repo, g };
}

const unique = (stem: string): string => `${stem}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

afterEach(async () => {
  _setAsideDeleterForTest(null);
  await setAsideFoldersDeleted();
});

describe("cleanupWorktree", () => {
  it("frees the path and git's record at once, and deletes the copy's files after it returns", async () => {
    const { repo, g } = initRepo();
    const name = unique("aside-c1");
    const branch = `autobuild/${name}`;
    const handed: string[] = [];
    // Nothing is deleted until the test says so: what the call itself did is
    // then plain to see.
    _setAsideDeleterForTest(async (path) => { handed.push(path); });
    try {
      const wt = await createNamedWorktree(name, branch, repo, "run-1");
      expect(wt).not.toBeNull();
      mkdirSync(join(wt!.path, "dist", "assets"), { recursive: true });
      writeFileSync(join(wt!.path, "dist", "assets", "main.js"), "built output");
      activeWorktrees.get(name)!.mergedSuccessfully = true;

      await cleanupWorktree(name);

      expect(existsSync(wt!.path)).toBe(false);
      expect(g(["worktree", "list", "--porcelain"])).not.toContain(basename(wt!.path));
      expect(g(["branch", "--list", branch])).toBe("");
      expect(activeWorktrees.has(name)).toBe(false);

      // The files are where the call put them, not deleted by it.
      expect(handed).toHaveLength(1);
      const aside = handed[0];
      expect(dirname(aside)).toBe(dirname(wt!.path));
      expect(basename(aside).startsWith(`${SET_ASIDE_PREFIX}${basename(wt!.path)}-`)).toBe(true);
      expect(readFileSync(join(aside, "dist", "assets", "main.js"), "utf-8")).toBe("built output");
      // No `.git`: the start-up sweep takes it for a remnant (below).
      expect(existsSync(join(aside, ".git"))).toBe(false);
      await removeWorktreeFolder(aside, () => {});
    } finally {
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("deletes the set-aside copy in the background, and a new copy can take the name meanwhile", async () => {
    const { repo } = initRepo();
    const name = unique("aside-c2");
    const branch = `autobuild/${name}`;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let aside = "";
    _setAsideDeleterForTest(async (path) => {
      aside = path;
      await held;
      await removeWorktreeFolder(path, () => {});
    });
    try {
      const first = await createNamedWorktree(name, branch, repo, "run-1");
      activeWorktrees.get(name)!.mergedSuccessfully = true;
      await cleanupWorktree(name);
      expect(existsSync(aside)).toBe(true);

      // The retry of the same chunk gets the same folder and branch names.
      const second = await createNamedWorktree(name, branch, repo, "run-2");
      expect(second?.path).toBe(first!.path);
      expect(second?.branch).toBe(branch);

      release();
      await setAsideFoldersDeleted();
      expect(existsSync(aside)).toBe(false);
      expect(existsSync(second!.path)).toBe(true);
    } finally {
      release();
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      await setAsideFoldersDeleted();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("removeWorktreeAside", () => {
  it("puts back a folder git will not drop, for the in-place removal to report", async () => {
    const parent = mkdtempSync(join(tmpdir(), "lax-wt-aside-plain-"));
    const folder = join(parent, "not-a-worktree");
    mkdirSync(folder);
    writeFileSync(join(folder, "kept.txt"), "kept");
    const handed: string[] = [];
    _setAsideDeleterForTest(async (path) => { handed.push(path); });
    try {
      // tmpdir is no git repository, so git has no worktree to drop.
      expect(await removeWorktreeAside(folder, tmpdir())).toBe(false);
      expect(readFileSync(join(folder, "kept.txt"), "utf-8")).toBe("kept");
      expect(readdirSync(parent)).toEqual(["not-a-worktree"]);
      expect(handed).toEqual([]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("a set-aside copy the server never finished deleting goes at the next start", async () => {
    const base = join(mkdtempSync(join(tmpdir(), "lax-wt-aside-boot-")), "lax-worktrees");
    const aside = join(base, `${SET_ASIDE_PREFIX}autobuild-c1-4242-1`);
    mkdirSync(join(aside, "dist"), { recursive: true });
    writeFileSync(join(aside, "dist", "main.js"), "built output");
    expect(await reapWorktreeRemnants(base)).toEqual([aside]);
    expect(existsSync(aside)).toBe(false);
  });

  it("says no for a path that is not there", async () => {
    expect(await removeWorktreeAside(join(tmpdir(), unique("lax-no-such-worktree")), tmpdir())).toBe(false);
  });

  it("unlinks a link into the parent's packages before the copy is handed to the delete", async () => {
    const { repo, g } = initRepo();
    const name = unique("aside-c3");
    const deps = join(repo, "node_modules");
    mkdirSync(join(deps, "react"), { recursive: true });
    writeFileSync(join(deps, "react", "index.js"), "the parent's real dependency");
    try {
      const wt = await createNamedWorktree(name, `autobuild/${name}`, repo, "run-1");
      const link = join(wt!.path, "node_modules");
      if (!existsSync(link)) symlinkSync(deps, link, "junction");
      // Straight to the helper: cleanupWorktree unlinks this one itself first.
      expect(await removeWorktreeAside(wt!.path, repo)).toBe(true);
      await setAsideFoldersDeleted();
      expect(existsSync(join(deps, "react", "index.js"))).toBe(true);
      expect(readdirSync(dirname(wt!.path)).filter((n) => n.includes(basename(wt!.path)))).toEqual([]);
      expect(g(["worktree", "list", "--porcelain"])).not.toContain(basename(wt!.path));
    } finally {
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// The boot sweep's verdict on a folder no ownership record vouches for: each
// fact about the folder, and what it means for the folder (worktree-unowned.ts).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const kept: Array<{ path: string; reason: string }> = [];
vi.mock("../inbox/producers.js", () => ({
  inboxWorktreeKept: (k: { path: string; reason: string }) => { kept.push(k); return true; },
}));

const { judgeUnownedWorktree } = await import("./worktree-unowned.js");
const { markCheckoutInUse, releaseCheckout } = await import("./worktree-core.js");

const roots: string[] = [];

function run(cwd: string, args: string[]): string {
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  return execFileSync("git", args, {
    cwd, encoding: "utf-8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_SYSTEM: nullDevice },
  }).trim();
}

/** A repo with one commit on main, and a worktree of it at `<root>/base/<name>`. */
function repoWithWorktree(name: string, addArgs: string[] = ["--detach"]): { repo: string; wt: string } {
  const root = mkdtempSync(join(tmpdir(), "lax-unowned-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  run(repo, ["init", "-q"]);
  run(repo, ["config", "user.email", "unowned@test.invalid"]);
  run(repo, ["config", "user.name", "Unowned Test"]);
  writeFileSync(join(repo, "base.txt"), "base\n");
  run(repo, ["add", "base.txt"]);
  run(repo, ["commit", "-q", "-m", "base"]);
  run(repo, ["branch", "-M", "main"]);
  const wt = join(root, "base", name);
  run(repo, ["worktree", "add", "-q", ...addArgs, wt, "main"]);
  return { repo, wt };
}

function commitIn(wt: string, file: string): void {
  writeFileSync(join(wt, file), `${file}\n`);
  run(wt, ["add", file]);
  run(wt, ["commit", "-q", "-m", file]);
}

beforeEach(() => { kept.length = 0; });
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

describe("a folder no record vouches for", () => {
  it("is deleted when its repository no longer exists", async () => {
    const { repo, wt } = repoWithWorktree("orphan");
    writeFileSync(join(wt, "unsaved.txt"), "x\n");
    rmSync(repo, { recursive: true, force: true });

    const verdict = await judgeUnownedWorktree(wt, false);

    expect(verdict).toEqual({ disposition: "disposable", reason: expect.stringContaining("no longer exists") });
    expect(existsSync(wt)).toBe(false);
    expect(kept).toEqual([]);
  });

  it("is removed when clean and detached at a commit a branch holds", async () => {
    const { repo, wt } = repoWithWorktree("detached-held");

    const verdict = await judgeUnownedWorktree(wt, false);

    expect(verdict.disposition).toBe("disposable");
    expect(existsSync(wt)).toBe(false);
    expect(run(repo, ["worktree", "list", "--porcelain"])).not.toContain("detached-held");
  });

  it("is removed when clean on a branch, and the branch keeps its commits", async () => {
    const { repo, wt } = repoWithWorktree("on-branch", ["-b", "scratch/work"]);
    commitIn(wt, "work.txt");
    const tip = run(wt, ["rev-parse", "HEAD"]);

    const verdict = await judgeUnownedWorktree(wt, false);

    expect(verdict).toEqual({ disposition: "disposable", reason: expect.stringContaining("scratch/work") });
    expect(existsSync(wt)).toBe(false);
    expect(run(repo, ["rev-parse", "scratch/work"])).toBe(tip);
  });

  it("is kept and reported when detached at a commit no branch holds", async () => {
    const { wt } = repoWithWorktree("detached-unique");
    commitIn(wt, "only-here.txt");

    const verdict = await judgeUnownedWorktree(wt, false);

    expect(verdict.disposition).toBe("ambiguous");
    expect(readFileSync(join(wt, "only-here.txt"), "utf-8")).toBe("only-here.txt\n");
    expect(kept).toEqual([{ path: wt, reason: expect.stringContaining("no branch holds") }]);
  });

  it("is kept and reported when it has uncommitted changes", async () => {
    const { wt } = repoWithWorktree("dirty");
    writeFileSync(join(wt, "base.txt"), "changed\n");

    const verdict = await judgeUnownedWorktree(wt, false);

    expect(verdict.disposition).toBe("ambiguous");
    expect(kept).toEqual([{ path: wt, reason: "it has uncommitted changes" }]);
  });

  it("is kept and reported when git no longer lists it", async () => {
    const { repo, wt } = repoWithWorktree("forgotten");
    rmSync(join(repo, ".git", "worktrees", "forgotten"), { recursive: true, force: true });

    const verdict = await judgeUnownedWorktree(wt, false);

    expect(verdict.disposition).toBe("ambiguous");
    expect(existsSync(wt)).toBe(true);
    expect(kept).toEqual([{ path: wt, reason: expect.stringContaining("no longer lists it") }]);
  });

  it("is kept and reported when it is a repository of its own", async () => {
    const root = mkdtempSync(join(tmpdir(), "lax-unowned-clone-"));
    roots.push(root);
    run(root, ["init", "-q", "own"]);

    const verdict = await judgeUnownedWorktree(join(root, "own"), false);

    expect(verdict.disposition).toBe("ambiguous");
    expect(kept).toEqual([{ path: join(root, "own"), reason: expect.stringContaining("repository of its own") }]);
  });

  it("is left alone, unreported, while its recorded owner still runs", async () => {
    const { wt } = repoWithWorktree("in-use");

    const verdict = await judgeUnownedWorktree(wt, true);

    expect(verdict.disposition).toBe("ambiguous");
    expect(existsSync(wt)).toBe(true);
    expect(kept).toEqual([]);
  });

  it("is left alone, unreported, while this process uses it", async () => {
    const { wt } = repoWithWorktree("gate-base");
    markCheckoutInUse(wt);
    try {
      const verdict = await judgeUnownedWorktree(wt, false);
      expect(verdict).toEqual({ disposition: "ambiguous", reason: "this process is using it" });
      expect(existsSync(wt)).toBe(true);
    } finally { releaseCheckout(wt); }
    expect(kept).toEqual([]);
  });

  it("reports the same folder kept for the same reason in the same words, so the inbox raises it once", async () => {
    const { wt } = repoWithWorktree("twice");
    writeFileSync(join(wt, "base.txt"), "changed\n");

    await judgeUnownedWorktree(wt, false);
    await judgeUnownedWorktree(wt, false);

    expect(kept).toHaveLength(2);
    expect(kept[0]).toEqual(kept[1]);
  });
});

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { locateInRepo } from "./repo-locate.js";

// The key names a repo across processes: a changed spelling would split one
// repo's claims in two, so these pin the exact string, not just equality.
describe("the repo key of each kind of checkout", () => {
  let root: string;
  let repo: string;
  let linked: string;
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" });
  const folder = (name: string) => { const dir = join(root, name); mkdirSync(dir, { recursive: true }); return dir; };
  const keyFor = (checkout: string) => locateInRepo(join(checkout, "a.txt"))?.repoKey;
  const spelled = (path: string) => {
    const slashed = path.replace(/\\/g, "/");
    return process.platform === "win32" || process.platform === "darwin" ? slashed.toLowerCase() : slashed;
  };

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-repo-locate-")));
    repo = folder("Repo");
    g(repo, "init", "-q"); g(repo, "config", "user.email", "t@t"); g(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "a.txt"), "a"); g(repo, "add", "-A"); g(repo, "commit", "-qm", "a");
    linked = join(root, "linked");
    g(repo, "worktree", "add", "-q", linked);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

  it("is the main checkout's .git folder, for the main checkout and a linked worktree", () => {
    expect(keyFor(repo)).toBe(spelled(join(repo, ".git")));
    expect(keyFor(linked)).toBe(spelled(join(repo, ".git")));
  });

  it.each(["GIT_DIR", "GIT_COMMON_DIR"])("is the same with %s set: nothing here asks git instead", (name) => {
    vi.stubEnv(name, join(root, "elsewhere", ".git"));
    expect(keyFor(repo)).toBe(spelled(join(repo, ".git")));
    expect(keyFor(linked)).toBe(spelled(join(repo, ".git")));
  });

  it("is a submodule's own git dir, which has no commondir", () => {
    const modules = folder(join("Repo", ".git", "modules", "sub"));
    const sub = folder(join("Repo", "sub"));
    writeFileSync(join(sub, ".git"), "gitdir: ../.git/modules/sub  \n");
    expect(keyFor(sub)).toBe(spelled(modules));
  });

  it("is none for a .git file that names no git dir, and the folder itself for a blank name", () => {
    const broken = folder("broken");
    writeFileSync(join(broken, ".git"), "not a git file\n");
    expect(locateInRepo(join(broken, "a.txt"), broken)?.repoKey).toBe(`dir:${spelled(broken)}`);
    expect(keyFor(broken)).toBeUndefined();
    writeFileSync(join(broken, ".git"), "gitdir: \n");
    expect(keyFor(broken)).toBe(spelled(broken));
  });
});

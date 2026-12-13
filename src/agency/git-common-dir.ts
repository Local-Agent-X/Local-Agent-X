import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * The common git dir of the checkout rooted at `cwd`, read from the files git
 * reads to answer `rev-parse --git-common-dir`: `.git` is that dir in a main
 * checkout; in a linked worktree it is a file naming the worktree's own git
 * dir, whose `commondir` names the common one (a submodule's has none: its
 * git dir is the common dir). Every ownership check runs through here, several
 * per merge, and starting git costs ~60 ms on Windows to read two small files
 * (2026-12-12: six per worker merge). Null, and git is asked, for anything
 * else: a bare repo, GIT_DIR or GIT_COMMON_DIR set, a path below the root.
 */
export function commonGitDirFromFiles(cwd: string): string | null {
  if (process.env.GIT_DIR || process.env.GIT_COMMON_DIR) return null;
  const dotGit = join(cwd, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return resolve(dotGit);
    const named = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf-8"));
    if (!named) return null;
    const gitDir = resolve(cwd, named[1]);
    const common = join(gitDir, "commondir");
    return existsSync(common) ? resolve(gitDir, readFileSync(common, "utf-8").trim()) : gitDir;
  } catch {
    return null; // no .git here, or unreadable: git answers
  }
}

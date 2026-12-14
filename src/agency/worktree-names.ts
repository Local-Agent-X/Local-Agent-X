/**
 * Free names for a new named worktree: the branch (a merged leftover of the
 * name is deleted, an unmerged one is side-stepped to `<name>-N`) and the
 * folder (a leftover folder is side-stepped the same way, never deleted).
 */
import { existsSync } from "node:fs";

import { gitAsync, logger } from "./worktree-core.js";
import { listCheckedOutBranches } from "./worktree-junctions.js";

/** Upper bound on `<branch>-N` probes before giving up. Reaching it means that
 *  many unmerged leftovers of ONE name — something upstream is wrong, and a
 *  loud creation failure (via the caller's catch) beats an endless probe. */
const MAX_STALE_BRANCH_SUFFIX = 20;

async function branchExists(branch: string, repoRoot: string): Promise<boolean> {
  try { await gitAsync(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot); return true; }
  catch { return false; }
}

/**
 * Preflight for createNamedWorktree: the requested branch may already exist
 * from a PREVIOUS run. auto-build names `autobuild/c<N>` from the chunk number
 * alone, so run N+1 collides with run N; the recovery path only re-adopts a
 * worktree whose runId matches, and a merged-but-unswept branch has no
 * worktree at all — so `git branch <name> HEAD` fails and takes the whole
 * worktree creation with it.
 *
 * Policy mirrors cleanupWorktree: delete the leftover ONLY when git proves it
 * fully merged (`-d`, never `-D`) and no worktree has it checked out. Otherwise
 * preserve it untouched and cut on the first free `<name>-2`, `<name>-3`, … so
 * unmerged work is never lost and creation never fails on a leftover. Returns
 * the branch name to actually create.
 */
export async function resolveStaleBranchName(branchName: string, repoRoot: string): Promise<string> {
  if (!await branchExists(branchName, repoRoot)) return branchName;
  let checkedOut: Set<string>;
  try { checkedOut = await listCheckedOutBranches(repoRoot); }
  catch { checkedOut = new Set(); } // unknown → `-d` below still refuses a checked-out branch
  // Why `candidate` cannot be (re)created, or null when it is free: absent, or
  // a merged leftover that `-d` just removed. Applied to the suffixes too, so a
  // merged `<name>-2` from an earlier side-step is reclaimed, not skipped.
  const blocker = async (candidate: string): Promise<string | null> => {
    if (!await branchExists(candidate, repoRoot)) return null;
    if (checkedOut.has(candidate)) return "checked out by another worktree";
    try {
      await gitAsync(["branch", "-d", candidate], repoRoot);
      logger.info(`[worktree] Deleted stale merged branch ${candidate} so its name can be reused`);
      return null;
    } catch {
      return "unmerged, git branch -d refused";
    }
  };
  const reason = await blocker(branchName);
  if (reason === null) return branchName;
  for (let n = 2; n <= MAX_STALE_BRANCH_SUFFIX; n++) {
    const candidate = `${branchName}-${n}`;
    if (await blocker(candidate) !== null) continue;
    logger.warn(`[worktree] Stale branch ${branchName} preserved (${reason}); creating worktree on ${candidate} instead`);
    return candidate;
  }
  throw new Error(`no free branch name for ${branchName}: ${MAX_STALE_BRANCH_SUFFIX} stale suffixes already exist`);
}

/**
 * The folder for a new worktree: `preferred`, or the first free `<preferred>-2`,
 * `-3`, … when a folder is already there. A cleaned-up worktree's folder can
 * outlive its git registration on Windows (a process still holding a file in
 * it), and `git worktree add` refuses an existing path: the next run's chunk
 * then built without isolation (label-check, 2026-11-21). The leftover is
 * never deleted here: it is not this run's to judge.
 */
export function freeWorktreePath(preferred: string): string {
  if (!existsSync(preferred)) return preferred;
  for (let n = 2; n <= MAX_STALE_BRANCH_SUFFIX; n++) {
    const candidate = `${preferred}-${n}`;
    if (!existsSync(candidate)) {
      logger.warn(`[worktree] ${preferred} is still on disk from an earlier worktree; using ${candidate}`);
      return candidate;
    }
  }
  throw new Error(`no free worktree folder for ${preferred}: ${MAX_STALE_BRANCH_SUFFIX} leftovers already exist`);
}

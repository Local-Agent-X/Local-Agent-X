/**
 * Boot-sweep safety: reap ONLY the app's own %TEMP% worktrees, never a user's
 * live checkout.
 *
 * The sweep once ran a REPO-GLOBAL `git worktree prune` with no cwd, so on a
 * developer's checkout it de-registered the user's sibling worktrees and, via
 * Git's auto-gc, deleted objects only they reached ("bad object HEAD"). Its
 * guard then skipped the whole sweep on any repo with a worktree outside
 * WORKTREE_BASE, which every dev checkout has, so nothing was ever reaped
 * there: merged agent branches piled up. The two jobs carry different risks
 * and are now separate. The prune is gone: each record of a worktree under
 * WORKTREE_BASE whose folder is missing is dropped on its own, and no other
 * record is touched. Deleting a merged agent branch loses nothing (its commits
 * are on the base, and git refuses a branch a worktree holds), so it always runs.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import { checkoutIsInUse, git, logger, WORKTREE_BASE } from "./worktree-core.js";
import { pruneMergedAgentBranches, unlinkAllShallowReparsePoints } from "./worktree-junctions.js";
import { removeWorktreeFolder } from "./worktree-leftovers.js";

/**
 * Case-normalized realpath, falling back to a plain resolve when the path is
 * absent (a prunable worktree whose dir is already gone). Both WORKTREE_BASE and
 * the candidate paths pass through here so separators + casing compare cleanly.
 */
function normalizePath(p: string): string {
  let value: string;
  try { value = realpathSync.native(p); } catch { value = resolve(p); }
  value = resolve(value);
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/** True when `p` is a folder inside `base` (not `base` itself). */
export function isInsideBase(p: string, base = WORKTREE_BASE): boolean {
  const root = normalizePath(base);
  return normalizePath(p).startsWith(root + sep);
}

/**
 * Drop git's record of every worktree of `repoRoot` that lives under `base`
 * and whose folder is gone: what `git worktree prune` does, one record at a
 * time, so a record of the user's own worktree elsewhere is never touched. A
 * locked record is left, as git leaves it. Returns the folders dropped.
 */
export function dropVanishedOwnRecords(repoRoot: string, base = WORKTREE_BASE): string[] {
  let admin: string;
  try {
    const common = git(["rev-parse", "--git-common-dir"], repoRoot);
    admin = join(isAbsolute(common) ? common : join(repoRoot, common), "worktrees");
  } catch { return []; }
  let ids: string[];
  try { ids = readdirSync(admin); } catch { return []; }
  const dropped: string[] = [];
  for (const id of ids) {
    const record = join(admin, id);
    let wtPath: string;
    try { wtPath = dirname(readFileSync(join(record, "gitdir"), "utf-8").trim()); } catch { continue; }
    if (!isInsideBase(wtPath, base) || existsSync(wtPath) || existsSync(join(record, "locked"))) continue;
    try { rmSync(record, { recursive: true, force: true }); dropped.push(wtPath); }
    catch (e) { logger.warn(`[worktree] record of vanished ${wtPath} could not be dropped: ${(e as Error).message}`); }
  }
  if (dropped.length) logger.info(`[worktree] dropped ${dropped.length} record(s) of worktrees whose folder is gone: ${dropped.join(", ")}`);
  return dropped;
}

/** Resolve the repo the app itself runs from (its install / dev checkout). */
function resolveAppRepoRoot(): string | null {
  try { return git(["rev-parse", "--show-toplevel"], process.cwd()); }
  catch { return null; }
}

/**
 * Reap the app's own leftovers in `repoRoot`: the records of its vanished
 * worktrees and its merged agent branches. Never a repo-global prune.
 */
export async function reapAppOwnWorktrees(repoRoot: string | null = resolveAppRepoRoot()): Promise<void> {
  if (!repoRoot) return;
  dropVanishedOwnRecords(repoRoot);
  await pruneMergedAgentBranches(repoRoot);
}

/**
 * Delete what is left of worktrees git has already removed. `git worktree
 * remove` drops the `.git` link first and then the files; on Windows a file a
 * just-killed process still held stops it there, and the folder stayed for
 * good: the recovery sweep reads a folder with no `.git` as "not a verifiable
 * git worktree" and leaves it. Five such folders held 2.4 GB of app copies and
 * node_modules in Temp on 2026-11-25. A folder that is still some program's
 * current directory is held for as long as that program runs: what a worker
 * left running there is ended first (worktree-leftovers.ts).
 *
 * A folder with a `.git` is a worktree, live or recoverable, and is the
 * recovery sweep's (reconcileWorktreeBase); one that is itself a link is never
 * followed. Junctions inside (a node_modules pointing at a parent's real
 * dependencies) are unlinked before the delete, and a folder holding one that
 * will not unlink is left alone, as cleanupWorktree does.
 */
export async function reapWorktreeRemnants(base = WORKTREE_BASE): Promise<string[]> {
  if (!existsSync(base)) return [];
  let names: string[];
  try { names = readdirSync(base); } catch { return []; }
  const removed: string[] = [];
  for (const name of names) {
    const path = join(base, name);
    let entry: ReturnType<typeof lstatSync>;
    try { entry = lstatSync(path); } catch { continue; }
    // A plain file here belongs to no worktree (a log a shell command wrote):
    // the base is the app's, so it goes. A link is never followed or removed.
    if (entry.isFile()) {
      try { rmSync(path, { force: true }); removed.push(path); }
      catch (e) { logger.warn(`[worktree] leftover file ${path} could not be deleted: ${(e as Error).message}`); }
      continue;
    }
    if (!entry.isDirectory()) continue;
    if (existsSync(join(path, ".git")) || checkoutIsInUse(path)) continue;
    const stuck = await unlinkAllShallowReparsePoints(path);
    if (stuck.length) {
      logger.warn(`[worktree] leftover ${path} kept: a link inside would not unlink (${stuck.join(", ")})`);
      continue;
    }
    const gone = await removeWorktreeFolder(
      path,
      (reason) => logger.warn(`[worktree] leftover ${path} could not be deleted: ${reason}`),
      (line) => logger.info(`[worktree] ${line}`),
    );
    if (gone) removed.push(path);
  }
  if (removed.length) logger.info(`[worktree] deleted ${removed.length} leftover(s) in the worktree folder: ${removed.join(", ")}`);
  return removed;
}


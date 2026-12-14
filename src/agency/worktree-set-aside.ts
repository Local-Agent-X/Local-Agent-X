/**
 * Removing a finished worktree without holding the server while its files are
 * deleted.
 *
 * `git worktree remove` deletes every file of the copy before it returns, and
 * cleanupWorktree used to run it synchronously: a build's copy holds its build output
 * and installed packages, so the server answered nothing for 4 to 7 seconds
 * each time a chunk landed or was set aside (five event-loop blocks of 5.6 to
 * 10.7 s in the desktop log, 2026-11-26 and 27; git took 2.0 s to remove a
 * 20,000-file copy that a rename took 0.07 s to move).
 *
 * So the folder is renamed to a sibling first, which costs the same whatever
 * it holds. Git is then asked to remove a worktree whose folder is no longer
 * there, which only drops its record of it, and the files are deleted in the
 * background. The caller sees what it saw before: the path is free and git no
 * longer lists the worktree when the call returns.
 *
 * A folder that cannot be renamed (a program still running inside it holds it
 * on Windows) or that git will not drop is put back, and the caller removes it
 * in place as it always did. A set-aside folder the server did not finish
 * deleting has no `.git` and is deleted at the next start
 * (worktree-boot-sweep.ts `reapWorktreeRemnants`).
 */
import { renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { gitAsync, logger, worktreeRemoveArgs } from "./worktree-core.js";
import { unlinkAllShallowReparsePoints } from "./worktree-junctions.js";
import { removeWorktreeFolder } from "./worktree-leftovers.js";

/** A set-aside folder's name starts with this; no worktree is ever named so. */
export const SET_ASIDE_PREFIX = ".removing-";

type DeleteFolder = (path: string) => Promise<unknown>;

const deleteInBackground: DeleteFolder = (path) => removeWorktreeFolder(
  path,
  (reason) => logger.warn(`[worktree] set-aside copy ${path} could not be deleted: ${reason}`),
  (line) => logger.info(`[worktree] ${line}`),
);

let deleteFolder: DeleteFolder = deleteInBackground;
let counter = 0;
const deleting = new Set<Promise<unknown>>();

/**
 * Remove the worktree at `wtPath` of `repoRoot`, deleting its files after the
 * call returns. True when the path is free and git has dropped the worktree;
 * false when the folder is where it was and the caller must remove it in place.
 *
 * Every link at the shallow places a worktree gets one (a node_modules pointing
 * at the parent's real packages) is unlinked first, as the start-up sweep does
 * before the same background delete; a folder holding one that will not unlink
 * is left to the caller.
 */
export async function removeWorktreeAside(wtPath: string, repoRoot: string): Promise<boolean> {
  if ((await unlinkAllShallowReparsePoints(wtPath)).length > 0) return false;
  const aside = join(dirname(wtPath), `${SET_ASIDE_PREFIX}${basename(wtPath)}-${process.pid}-${++counter}`);
  try { renameSync(wtPath, aside); } catch { return false; } // held open, or already gone
  try {
    await gitAsync(worktreeRemoveArgs(wtPath), repoRoot);
  } catch {
    // Not a worktree git knows, or a git that will not remove one it cannot
    // see: back where it was, for the in-place removal to handle and report.
    try { renameSync(aside, wtPath); }
    catch (e) { logger.warn(`[worktree] ${wtPath} was set aside as ${aside} and could not be put back: ${(e as Error).message}`); }
    return false;
  }
  // Its `.git` names a record git just dropped. Without it the folder reads as
  // a remnant, which is what the next start deletes if this delete is cut short.
  try { rmSync(join(aside, ".git"), { force: true }); } catch { /* the background delete takes it */ }
  const run: Promise<unknown> = deleteFolder(aside).catch(() => {}).finally(() => { deleting.delete(run); });
  deleting.add(run);
  return true;
}

/** Settles once every set-aside folder handed over so far has been dealt with. */
export async function setAsideFoldersDeleted(): Promise<void> {
  while (deleting.size > 0) await Promise.all([...deleting]);
}

/** Test seam: what deletes a set-aside folder (null restores the real one). */
export function _setAsideDeleterForTest(fn: DeleteFolder | null): void {
  deleteFolder = fn ?? deleteInBackground;
}

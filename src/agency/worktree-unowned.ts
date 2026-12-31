/**
 * What the boot sweep does with a folder in the worktree base that no
 * ownership record vouches for: one a shell command made, one whose record
 * was lost, one detached by hand, or one whose repository is gone.
 *
 * Every such folder used to be kept as "ambiguous" for good, and no one was
 * told: on 2026-12-13 five of them sat in the base, two pointing at a test
 * repository deleted days before. The verdict is now made from facts about
 * that one folder, never from its name or age:
 *
 * - its repository no longer exists: nothing can be recovered into it, and
 *   the folder goes;
 * - git lists it, nothing in it is uncommitted, and every commit it holds is
 *   on a branch: removing it loses nothing, and it goes;
 * - anything else (uncommitted files, commits no branch holds, a repository
 *   of its own, a worktree git no longer lists): it is kept, and the user is
 *   told once what it is and why, in the inbox. The same folder kept for the
 *   same reason is not reported again.
 *
 * A folder whose recorded owner is still running is left alone, unreported.
 * Links inside a folder (a `node_modules` junction into a real checkout) are
 * unlinked before any delete, and a folder with one that will not unlink is
 * kept.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { onOtherComputerThan } from "../security/layer/local-path.js";
import { checkoutIsInUse, gitAsync, logger, worktreeRemoveArgs } from "./worktree-core.js";
import { unlinkAllShallowReparsePoints } from "./worktree-junctions.js";
import { removeWorktreeFolder } from "./worktree-leftovers.js";
import { inboxWorktreeKept } from "../inbox/producers.js";

export type UnownedVerdict =
  | { disposition: "disposable"; reason: string }
  | { disposition: "ambiguous"; reason: string };

/** Where a worktree folder's `.git` file points: its record in the repository,
 *  or null when `.git` is not such a file. */
function gitdirOf(wtPath: string): string | null {
  const dotGit = join(wtPath, ".git");
  try {
    if (!statSync(dotGit).isFile()) return null;
    const line = readFileSync(dotGit, "utf-8").trim();
    if (!line.startsWith("gitdir:")) return null;
    const target = line.slice("gitdir:".length).trim();
    const record = isAbsolute(target) ? target : resolve(wtPath, target);
    return onOtherComputerThan([wtPath], record) ? null : record;
  } catch { return null; }
}

async function deleteFolder(wtPath: string, why: string): Promise<UnownedVerdict> {
  const stuck = await unlinkAllShallowReparsePoints(wtPath);
  if (stuck.length) return keep(wtPath, `a link inside it would not unlink (${stuck.join(", ")})`, false);
  const gone = await removeWorktreeFolder(wtPath, (reason) => logger.warn(`[worktree] ${wtPath} could not be deleted: ${reason}`));
  return gone ? { disposition: "disposable", reason: why } : { disposition: "ambiguous", reason: `${why}, but the delete failed` };
}

function keep(wtPath: string, reason: string, tell = true): UnownedVerdict {
  if (tell) inboxWorktreeKept({ path: wtPath, reason });
  return { disposition: "ambiguous", reason: `kept: ${reason}` };
}

/** True when `commit` is on at least one branch of the repository at `cwd`. */
async function onSomeBranch(commit: string, cwd: string): Promise<boolean> {
  const held = await gitAsync(["for-each-ref", "--contains", commit, "--format=%(refname)", "refs/heads"], cwd);
  return held.trim().length > 0;
}

/**
 * What removing the worktree at `wtPath` would lose, or null when nothing:
 * no uncommitted change, and every commit it holds is on a branch (its own,
 * or another's when it is detached). The one rule for the boot sweep and for
 * the agent's own scratch checkouts (scratch-checkout.ts).
 */
export async function whatRemovingLoses(wtPath: string): Promise<string | null> {
  const dirty = await gitAsync(["status", "--porcelain"], wtPath);
  if (dirty.trim()) return "it has uncommitted changes";
  const branch = await gitAsync(["rev-parse", "--abbrev-ref", "HEAD"], wtPath);
  if (branch !== "HEAD") return null;
  const head = await gitAsync(["rev-parse", "HEAD"], wtPath);
  return (await onSomeBranch(head, wtPath)) ? null : `it is at commit ${head.slice(0, 10)}, which no branch holds`;
}

/**
 * Remove a worktree git lists, links inside it unlinked first: git's own
 * remove, then the folder when git left it. Null when it is gone, else why not.
 */
export async function removeListedWorktree(wtPath: string, repoRoot: string): Promise<string | null> {
  const stuck = await unlinkAllShallowReparsePoints(wtPath);
  if (stuck.length) return `a link inside it would not unlink (${stuck.join(", ")})`;
  try { await gitAsync(worktreeRemoveArgs(wtPath), repoRoot); }
  catch (e) { logger.warn(`[worktree] git could not remove ${wtPath}: ${(e as Error).message.split("\n")[0]}`); }
  if (!existsSync(wtPath)) return null;
  let why = "";
  const gone = await removeWorktreeFolder(wtPath, (reason) => { why = reason; });
  return gone ? null : `the folder could not be deleted: ${why}`;
}

/** Judge a registered worktree git still lists: remove it when that loses nothing. */
async function judgeListed(wtPath: string, repoRoot: string): Promise<UnownedVerdict> {
  const loses = await whatRemovingLoses(wtPath);
  if (loses) return keep(wtPath, loses);
  const branch = await gitAsync(["rev-parse", "--abbrev-ref", "HEAD"], wtPath);
  const why = branch === "HEAD" ? "clean, at a commit a branch holds" : `clean; its commits stay on branch ${branch}`;
  const failed = await removeListedWorktree(wtPath, repoRoot);
  if (!failed) return { disposition: "disposable", reason: why };
  logger.warn(`[worktree] ${wtPath} could not be removed: ${failed}`);
  return { disposition: "ambiguous", reason: `${why}, but ${failed}` };
}

/**
 * The verdict on a folder in the worktree base that no live, matching
 * ownership record vouches for. `ownerLive` says a record names a process that
 * is still running: such a folder is in use and is left alone.
 */
export async function judgeUnownedWorktree(wtPath: string, ownerLive: boolean): Promise<UnownedVerdict> {
  if (ownerLive) return { disposition: "ambiguous", reason: "its recorded owner is still running" };
  if (checkoutIsInUse(wtPath)) return { disposition: "ambiguous", reason: "this process is using it" };
  if (!existsSync(join(wtPath, ".git"))) return { disposition: "ambiguous", reason: "not a git worktree; left to the leftover sweep" };
  const gitdir = gitdirOf(wtPath);
  if (!gitdir) return keep(wtPath, "it is a repository of its own, not a worktree");
  // A linked worktree's record is <common git dir>/worktrees/<id>.
  const commonDir = dirname(dirname(gitdir));
  if (!existsSync(commonDir)) return deleteFolder(wtPath, `its repository (${dirname(commonDir)}) no longer exists`);
  if (!existsSync(gitdir)) return keep(wtPath, "git no longer lists it, so what it holds cannot be checked");
  try {
    return await judgeListed(wtPath, dirname(commonDir));
  } catch (e) {
    return keep(wtPath, `git could not read it (${(e as Error).message.split("\n")[0]})`);
  }
}

/**
 * node_modules junction management + reparse-safe teardown helpers.
 *
 * The boot-time orphan sweep itself lives in worktree-recovery.ts
 * (reconcileWorktreeBase); this module owns the junction primitives it and the
 * lifecycle teardown rely on (unlink reparse points, prune merged agent
 * branches).
 *
 * Junctions (Windows) / symlinks (Unix) share the parent repo's node_modules
 * and dist into a worktree so autopilot builds resolve deps without a per-shift
 * npm install. The hazard is that a force-recursive delete can traverse INTO a
 * live reparse point and delete the TARGET's contents (the parent's real
 * node_modules), so every destructive path unlinks reparse points FIRST.
 */

import { exec } from "node:child_process";
import { existsSync, readdirSync, lstatSync, realpathSync, unlinkSync, symlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { removeTreeRetrying } from "../util/remove-tree.js";
import { branchesBeingCut, gitAsync, logger } from "./worktree-core.js";

/** The shell runner for `mklink` and `rmdir`, awaited: they are cmd builtins,
 *  and a synchronous one held the server for each link of every worktree. */
const execAsync = promisify(exec);

/**
 * Junction (Windows) or symlink (Unix) a directory from src into dst.
 * Used to share node_modules + dist between the parent repo and the worktree
 * so autopilot doesn't need to npm-install per shift.
 */
export async function linkDirectoryInto(srcAbs: string, dstAbs: string): Promise<void> {
  if (!existsSync(srcAbs)) return;       // nothing to link
  if (existsSync(dstAbs)) return;        // already there (e.g. tracked dist)
  try {
    if (process.platform === "win32") {
      // Junction works without admin and is transparent to most tooling.
      await execAsync(`cmd /c mklink /J "${dstAbs}" "${srcAbs}"`, { encoding: "utf-8", timeout: 10_000, windowsHide: true });
    } else {
      symlinkSync(srcAbs, dstAbs, "dir");
    }
  } catch (e) {
    logger.warn(`[worktree] Failed to link ${srcAbs} -> ${dstAbs}: ${(e as Error).message}`);
  }
}

/**
 * Remove every node_modules junction we linked into a worktree, BEFORE any
 * destructive teardown (`git worktree remove --force`).
 *
 * linkDirectoryInto() junctions the parent repo's real node_modules into the
 * worktree so builds resolve deps without a per-shift npm install. A junction
 * is a reparse point; a force-recursive directory delete can traverse INTO it
 * and delete the TARGET's contents — i.e. the parent's real node_modules,
 * taking @esbuild/arikernel with it and bricking the app. Unlinking the
 * junction first removes the only thing that can be traversed.
 *
 * Returns the links it could NOT remove. A non-empty return means teardown
 * must refuse the destructive delete — the junction is still live and would be
 * traversed.
 */
/**
 * Unlink a single junction/symlink reparse point WITHOUT following it. A real
 * (non-link) entry or a missing path is left alone and counts as success — we
 * only ever remove reparse points, never real directories. On Windows `rmdir`
 * (no /S) removes ONLY the reparse point; if the target were a real non-empty
 * dir it fails safely without traversing in. Returns true if the link is gone
 * (removed / absent / not-a-link), false if it could not be unlinked.
 */
async function unlinkReparsePoint(link: string): Promise<boolean> {
  let st;
  try { st = lstatSync(link); } catch { return true; } // not present
  if (!st.isSymbolicLink()) return true;               // real entry — not ours, never delete
  try {
    if (process.platform === "win32") await execAsync(`cmd /c rmdir "${link}"`, { timeout: 10_000, windowsHide: true });
    else unlinkSync(link);
    return true;
  } catch (e) {
    logger.warn(`[worktree] Failed to unlink reparse point ${link}: ${(e as Error).message}`);
    return false;
  }
}

/**
 * True if `nmPath` exists and realpath-resolves OUTSIDE `sandboxRoot` — i.e. a
 * junction/symlink is still bridging the sandbox's node_modules into the
 * parent's real tree. A recursive delete (`rm -rf`, `git worktree remove`) or
 * `npm ci`'s clean step over such a path traverses the link and destroys the
 * parent — the loaded native modules of a running install (sqlite-vec's
 * vec0.dll) — which Windows then refuses with EPERM after a partial wipe.
 *
 * realpath FOLLOWS the reparse point regardless of how lstat classifies it, so
 * a junction that lstat misreads as a plain directory (the Windows quirk that
 * let the live install get wiped) is still caught here. This is the proof that
 * unlinkReparsePoint actually removed the link, rather than trusting its return.
 */
export function escapesSandbox(nmPath: string, sandboxRoot: string): boolean {
  let target: string;
  try { target = resolve(realpathSync(nmPath)); } catch { return false; } // absent → nothing to traverse
  let root: string;
  try { root = resolve(realpathSync(sandboxRoot)); } catch { root = resolve(sandboxRoot); }
  return target !== root && !target.startsWith(root + sep);
}

/** The shallow node_modules locations a worktree/update junction can live at:
 *  the root, desktop/, and one level under packages/. Junctions are always
 *  created at these known locations, so this is the full set without walking
 *  the tree. */
function shallowNodeModules(wtPath: string): string[] {
  const out = [join(wtPath, "node_modules"), join(wtPath, "desktop", "node_modules")];
  const pkgsDir = join(wtPath, "packages");
  if (existsSync(pkgsDir)) {
    for (const pkg of readdirSync(pkgsDir)) out.push(join(pkgsDir, pkg, "node_modules"));
  }
  return out;
}

export async function unlinkSharedJunctions(wtPath: string): Promise<string[]> {
  const stuck: string[] = [];
  for (const link of shallowNodeModules(wtPath)) {
    await unlinkReparsePoint(link);
    // Trust the realpath, not unlinkReparsePoint's return: a junction that
    // survived the unlink (a no-op rmdir, or one lstat misclassified as a real
    // dir) still resolves into the parent tree. Report it as stuck so callers
    // refuse the destructive delete that would traverse it.
    if (escapesSandbox(link, wtPath)) stuck.push(link);
  }
  return stuck;
}

/**
 * Find every junction/symlink at the shallow locations where a worktree
 * junction could live: the worktree's direct children, desktop/, and one level
 * under packages/. Junctions are always created shallow (node_modules,
 * desktop/node_modules, packages/<pkg>/node_modules, and any future one like dist), so this catches them all without
 * walking the entire source tree. Used by the boot sweep so a raw recursive
 * delete can never traverse a reparse point this helper missed.
 */
function scanReparsePoints(wtPath: string): string[] {
  const found: string[] = [];
  const scanDir = (dir: string) => {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e);
      try { if (lstatSync(p).isSymbolicLink()) found.push(p); } catch { /* skip unreadable */ }
    }
  };
  scanDir(wtPath);
  scanDir(join(wtPath, "desktop"));
  const pkgsDir = join(wtPath, "packages");
  if (existsSync(pkgsDir)) {
    try { for (const pkg of readdirSync(pkgsDir)) scanDir(join(pkgsDir, pkg)); } catch { /* skip */ }
  }
  return found;
}

/** Unlink every shallow reparse point before boot recovery removes a worktree. */
export async function unlinkAllShallowReparsePoints(wtPath: string): Promise<string[]> {
  const stuck: string[] = [];
  for (const path of scanReparsePoints(wtPath)) if (!await unlinkReparsePoint(path)) stuck.push(path);
  const remaining = scanReparsePoints(wtPath);
  const escaped = shallowNodeModules(wtPath).filter(path => escapesSandbox(path, wtPath));
  return [...new Set([...stuck, ...remaining, ...escaped])];
}

/**
 * Delete the tree at `path` without ever deleting through a link: every place
 * the app links a tree to the live install is unlinked first, and a tree
 * holding a link that will not unlink is left alone, as cleanupWorktree
 * leaves its folder. A `path` that is itself a link loses the link, never what
 * it points at. Never throws; returns whether it is gone, and says why through
 * `onGiveUp` when it is not.
 */
export async function removeTreeAroundLinks(path: string, onGiveUp: (reason: string) => void): Promise<boolean> {
  await unlinkReparsePoint(path);
  let entry;
  try { entry = lstatSync(path); } catch { return true; } // absent, or the link just removed
  if (entry.isSymbolicLink() || escapesSandbox(path, dirname(path))) {
    onGiveUp("it is a link that would not unlink");
    return false;
  }
  if (entry.isDirectory()) {
    const stuck = await unlinkAllShallowReparsePoints(path);
    if (stuck.length > 0) {
      onGiveUp(`a link inside would not unlink (${stuck.join(", ")})`);
      return false;
    }
  }
  return removeTreeRetrying(path, onGiveUp);
}

/** Branch prefixes the merged-branch sweep may delete. Every prefix here is
 *  cut by the app for a flow of its own (`agent/<id>` by createWorktree, the
 *  rest by createNamedWorktree), so a human's own branches never match.
 *  autobuild/ names repeat across runs (`autobuild/c<N>` is keyed by chunk
 *  number alone), so a merged leftover MUST be swept or the next run finds its
 *  branch name already taken. A worker's `agent/<id>` is deleted by its own
 *  merge; one merged any other way (by hand, or kept and merged later) is
 *  left to this sweep. */
const PRUNABLE_AGENT_BRANCH_PREFIXES = ["agent/", "selfedit/", "autopilot/", "autobuild/"];

/** Branches currently checked out by ANY worktree of `repoRoot` (short names).
 *  Throws if git cannot list worktrees — callers decide whether that is fatal. */
export async function listCheckedOutBranches(repoRoot: string): Promise<Set<string>> {
  const checkedOut = new Set<string>();
  for (const line of (await gitAsync(["worktree", "list", "--porcelain"], repoRoot)).split("\n")) {
    if (line.startsWith("branch ")) checkedOut.add(line.slice(7).replace(/^refs\/heads\//, ""));
  }
  return checkedOut;
}

/**
 * Whether git still has a worktree on record at `wtPath` though its folder is
 * gone. Git keeps the record until a prune, and refuses to add a worktree
 * there again ("missing but already registered"). Throws if git cannot list
 * worktrees.
 */
export async function hasVanishedWorktreeAt(repoRoot: string, wtPath: string): Promise<boolean> {
  if (existsSync(wtPath)) return false;
  const key = (p: string): string => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  const want = key(wtPath);
  return (await gitAsync(["worktree", "list", "--porcelain"], repoRoot)).split("\n")
    .some((line) => line.startsWith("worktree ") && key(line.slice("worktree ".length).trim()) === want);
}

/**
 * After the orphan sweep, delete leftover agent branches (selfedit/<slug>/<ts>,
 * autopilot/<slug>/<ts>, autobuild/c<N>) that are FULLY MERGED into the current
 * base and not checked out in any worktree. A successful self_edit merge already
 * deletes its own branch; this catches the autopilot human-merge flow, where the
 * user merges the branch by hand and nothing in the app ever cleans up the dead
 * ref, and auto-build chunk branches whose run ended before its own cleanup.
 *
 * Merged-ONLY, deliberately narrower than "merged OR worktree-gone": a
 * held-for-review or gate-failed self_edit preserves its UNMERGED branch on
 * purpose (the user is told to `git diff`/`git merge` it) while the sweep above
 * removes that branch's worktree — so "worktree is gone" does NOT mean the work
 * is abandoned. `git branch -d` (lower-case) refuses to delete an unmerged
 * branch, so even a misclassified branch can't lose work.
 */
export async function pruneMergedAgentBranches(repoRoot: string): Promise<void> {
  let checkedOut: Set<string>;
  try { checkedOut = await listCheckedOutBranches(repoRoot); } catch { return; }

  let branches: string[];
  try {
    branches = (await gitAsync(["branch", "--merged"], repoRoot)).split("\n")
      .map(l => l.replace(/^[*+]\s*/, "").trim())
      .filter(Boolean);
  } catch { return; }

  let deleted = 0;
  for (const b of branches) {
    if (!PRUNABLE_AGENT_BRANCH_PREFIXES.some(p => b.startsWith(p)) || checkedOut.has(b) || branchesBeingCut.has(b)) continue;
    try { await gitAsync(["branch", "-d", b], repoRoot); deleted++; }
    catch { /* unmerged or still in use — leave it */ }
  }
  if (deleted) logger.info(`[worktree] orphan sweep: deleted ${deleted} merged agent branch(es)`);
}

/**
 * Worktree lifecycle: create / merge / cleanup, for both the agency
 * delegated-agent path (createWorktree, branch `agent/<id>`) and autopilot
 * (createNamedWorktree, caller-supplied branch).
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { activeWorktrees, branchesBeingCut, gitAsync, gitWritingCommit, commitPendingWork, commitWithFallbackIdentity, logger, MAX_CONCURRENT_WORKTREES, reRecordUnchangedFiles, WORKTREE_BASE, worktreeRemoveArgs, worktreeSlotAvailable } from "./worktree-core.js";
import { hasVanishedWorktreeAt, linkDirectoryInto, unlinkSharedJunctions } from "./worktree-junctions.js";
import { claimRecoveredWorktree, forgetWorktreeOwnership, ownsWorktree, registerWorktreeOwnership } from "./worktree-recovery.js";
import { findMergeOverlaps, noteMerged, overlapSummary, type MergeOverlap } from "./merge-overlap.js";
import { concludeResolvedMerge, conflictedFiles, type MergeConflictResolver } from "./worktree-merge-conflicts.js";
import { removeWorktreeFolder } from "./worktree-leftovers.js";
import { removeWorktreeAside } from "./worktree-set-aside.js";
import { freeWorktreePath, resolveStaleBranchName } from "./worktree-names.js";
import { oneGitChangeAtATime } from "./repo-git-queue.js";

/** Worktrees git is still cutting. The registry gets an entry only once git is
 *  done, and git is awaited, so without this two creations at once could each
 *  take the last slot under the cap. */
let creating = 0;
const slotFree = (): boolean => worktreeSlotAvailable() && activeWorktrees.size + creating < MAX_CONCURRENT_WORKTREES;

/** Cut `branch` at HEAD and check it out at `wtPath`. When the checkout is
 *  refused (a crashed run left a directory at the path), the branch just cut
 *  is deleted again, so a failed attempt leaves nothing behind.
 *
 *  A worktree whose folder vanished (deleted from outside, a temp cleaner)
 *  stays on git's record, and git refuses the path until that record goes:
 *  every resume of a build then cost the chunk its worktree, and it was built
 *  without isolation instead (label-check chunk 3, 2026-11-22). `--force`
 *  replaces exactly that one record, and is passed only when the folder is
 *  gone and git still lists it. The old worktree's branch is left as it is. */
async function addWorktreeOnNewBranch(repoRoot: string, wtPath: string, branch: string, startFrom = "HEAD"): Promise<void> {
  const vanished = await hasVanishedWorktreeAt(repoRoot, wtPath);
  if (vanished) logger.warn(`[worktree] ${wtPath} is on git's record but its folder is gone; replacing the record`);
  branchesBeingCut.add(branch);
  try {
    await gitAsync(["branch", branch, startFrom], repoRoot);
    try {
      await gitAsync(["worktree", "add", ...(vanished ? ["--force"] : []), wtPath, branch], repoRoot);
    } catch (e) {
      // `-d`, never `-D`: the branch sits at HEAD, so only a branch that gained
      // commits in between survives, and the add's error is the one reported.
      try { await gitAsync(["branch", "-d", branch], repoRoot); } catch { /* kept: it carries commits */ }
      throw e;
    }
  } finally { branchesBeingCut.delete(branch); }
}

/** Create an isolated worktree for an agent, of `repoDir`'s repository (a
 *  user project the agent was sent to) or, by default, of the repo the app
 *  runs from. */
export async function createWorktree(agentId: string, repoDir?: string, opts: { startFrom?: string } = {}): Promise<{ path: string; branch: string; repoRoot: string } | null> {
  let repoRoot: string;
  let baseBranch: string;
  try {
    // Resolve the repo from an EXPLICIT cwd (git() no longer defaults cwd to
    // process.cwd()).
    repoRoot = await gitAsync("rev-parse --show-toplevel", repoDir ?? process.cwd());
    baseBranch = await gitAsync("rev-parse --abbrev-ref HEAD", repoRoot);
  } catch (e) {
    logger.warn(`[worktree] Failed to resolve repository: ${(e as Error).message}`);
    return null;
  }
  const branch = `agent/${agentId}`;
  const recovered = claimRecoveredWorktree({
    name: agentId, branch, runId: agentId, repoRoot, baseBranch,
  });
  if (recovered) return { path: recovered.path, branch: recovered.branch, repoRoot };
  if (!slotFree()) {
    logger.warn(`[worktree] cap reached (${activeWorktrees.size}/${MAX_CONCURRENT_WORKTREES}) — refusing new worktree for ${agentId}`);
    return null;
  }
  creating++;
  try {
    const wtPath = join(WORKTREE_BASE, agentId);
    await oneGitChangeAtATime(repoRoot, () => addWorktreeOnNewBranch(repoRoot, wtPath, branch, opts.startFrom));

    const entry = registerWorktreeOwnership(agentId, {
      path: wtPath, branch, baseBranch, repoRoot, runId: agentId, mergedSuccessfully: false,
    }, agentId);
    activeWorktrees.set(agentId, entry);
    logger.info(`[worktree] Created ${wtPath} on branch ${branch} (base: ${baseBranch}${opts.startFrom ? `, carrying on from ${opts.startFrom}` : ""})`);
    return { path: wtPath, branch, repoRoot };
  } catch (e) {
    logger.warn(`[worktree] Failed to create: ${(e as Error).message}`);
    return null;
  } finally { creating--; }
}

/** Where a merge put the work: the base moved from `before` to `after`
 *  (merge-ledger.ts keeps it so the merge can be undone). */
export interface MergeLanding { repoRoot: string; baseBranch: string; branch: string; before: string; after: string }

type MergeResult = { merged: boolean; files: number; error?: string; overlaps?: MergeOverlap[]; overlapNote?: string; conflicted?: string[]; keptOnBranch?: string; landed?: MergeLanding };

/** Merge agent's changes back to the stored base branch. A conflict ends the
 *  merge with the branch kept, unless `resolveConflicts` settles every
 *  conflicted file by a rule of the caller's (worktree-merge-conflicts.ts).
 *  Merges into one repository run one at a time (repo-git-queue.ts). */
export function mergeWorktree(agentId: string, opts: { resolveConflicts?: MergeConflictResolver; keepOnConflict?: boolean } = {}): Promise<MergeResult> {
  const wt = activeWorktrees.get(agentId);
  if (!wt) return Promise.resolve({ merged: false, files: 0, error: "No worktree found" });
  return oneGitChangeAtATime(wt.repoRoot, () => mergeWorktreeNow(agentId, opts));
}

async function mergeWorktreeNow(agentId: string, opts: { resolveConflicts?: MergeConflictResolver; keepOnConflict?: boolean }): Promise<MergeResult> {
  const wt = activeWorktrees.get(agentId);
  if (!wt) return { merged: false, files: 0, error: "No worktree found" };
  if (!ownsWorktree(wt)) {
    activeWorktrees.delete(agentId);
    return { merged: false, files: 0, error: "Worktree ownership changed; preserved without merge" };
  }

  try {
    const onBranch = await gitAsync(["rev-parse", "--abbrev-ref", "HEAD"], wt.path);
    if (onBranch !== wt.branch) return await keepRunsOwnBranch(agentId, wt, onBranch);
    await commitPendingWork(agentId, wt.path);

    // Merge delta = base tip vs branch head, NOT the working-tree status. A
    // worktree whose changes are already committed (an update merge, a surgeon
    // that commits its own work) has a clean status but still carries commits
    // the base branch needs — short-circuiting on clean status would delete
    // the branch and silently drop them.
    const baseSha = await gitAsync(["rev-parse", wt.baseBranch], wt.repoRoot);
    const headSha = await gitAsync(["rev-parse", "HEAD"], wt.path);
    const fileCount = baseSha === headSha
      ? 0
      : (await gitAsync(["diff", "--name-only", `${baseSha}...${headSha}`], wt.path)).split("\n").filter(Boolean).length;
    if (fileCount === 0) {
      wt.mergedSuccessfully = true;
      await cleanupWorktreeNow(agentId);
      return { merged: true, files: 0 };
    }

    // Merge into the base branch WITHOUT switching the user's live checkout.
    // The old path ran `git checkout <base>` in the parent repo root, which
    // yanked the user onto another branch (or failed spuriously when their
    // tree was mid-edit) and let two finishing agents race the checkout.
    // Instead, integrate base INTO the agent branch inside the isolated
    // worktree — conflicts stay here, never in the user's checkout — which
    // makes the agent branch a strict descendant of base, then advance base
    // by a pure fast-forward that cannot conflict.
    // What this merge overlaps, read before the base is merged in: files both
    // sides changed (git merges those cleanly and tells nobody) and files
    // another live agent claims (merge-overlap.ts). Reported, never a block.
    const mergeFacts = { repoRoot: wt.repoRoot, worktreePath: wt.path, branch: wt.branch, baseBranch: wt.baseBranch, baseSha, headSha };
    const { changed, overlaps } = await findMergeOverlaps(mergeFacts);
    try {
      try {
        await gitWritingCommit(["merge", wt.baseBranch, "--no-edit"], wt.path);
      } catch (conflict) {
        if (!await concludeResolvedMerge(wt.path, opts.resolveConflicts)) throw conflict;
      }
      const mergedHead = await gitAsync(["rev-parse", "HEAD"], wt.path);

      const parentBranch = await gitAsync(["rev-parse", "--abbrev-ref", "HEAD"], wt.repoRoot);
      if (parentBranch === wt.baseBranch) {
        // The user is sitting on the base branch. A --ff-only merge (no
        // switch, no merge commit) updates just the agent's files, and git
        // refuses it on its own when one of them has an uncommitted edit, so
        // the user's work is never clobbered. An edit to a file the merge does
        // not touch never blocks it: requiring a clean tree set a reviewed
        // chunk aside because the build's lead had edited its own spec
        // mid-build (label-check-grok, 2026-11-25). Untracked files never
        // block either (a stray .builtref stopped every in-app update,
        // 2026-11-04), nor does a file rewritten with its same content
        // (label-check, 2026-11-23; worktree-core.ts).
        await reRecordUnchangedFiles(wt.repoRoot);
        try {
          await gitAsync(["merge", "--ff-only", wt.branch], wt.repoRoot);
        } catch (ffErr) {
          const dirty = await gitAsync(["status", "--porcelain", "--untracked-files=no"], wt.repoRoot);
          if (!dirty) throw ffErr;
          throw new Error(`parent working tree has uncommitted changes to files this merge changes (${dirty.split("\n").map((l) => l.trim().replace(/^\S+\s+/, "")).join(", ")})`);
        }
      } else {
        // Base branch is not checked out in the parent repo — advance its ref
        // directly. There is no working tree pointing at it to disturb.
        await gitAsync(["update-ref", `refs/heads/${wt.baseBranch}`, mergedHead], wt.repoRoot);
      }
      logger.info(`[worktree] Merged ${fileCount} files from ${agentId} into ${wt.baseBranch}`);
      noteMerged(mergeFacts, changed, overlaps);
      wt.mergedSuccessfully = true;
      await cleanupWorktreeNow(agentId);
      const landed = { repoRoot: wt.repoRoot, baseBranch: wt.baseBranch, branch: wt.branch, before: baseSha, after: mergedHead };
      return { merged: true, files: fileCount, landed, ...(overlaps.length ? { overlaps, overlapNote: overlapSummary(overlaps) } : {}) };
    } catch (mergeErr) {
      // Abort any half-finished worktree-side merge so the preserved agent
      // branch is left clean for the user to merge manually. If no merge was
      // in progress (e.g. the parent tree was dirty), `git merge --abort`
      // errors benignly — swallow it and surface the REAL reason instead of
      // letting the abort's error mask it (the "MERGE_HEAD missing" confusion).
      // Read before the abort clears them: the caller that can reconcile a
      // conflict needs to know it was one, and in which files.
      let conflicted: string[] = [];
      try { conflicted = await conflictedFiles(wt.path); } catch { /* no merge in progress */ }
      try { await gitAsync("merge --abort", wt.path); } catch { /* nothing in progress to abort */ }
      const reason = conflicted.length ? `conflicts in ${conflicted.join(", ")}` : (mergeErr as Error).message;
      logger.warn(`[worktree] Merge failed for ${agentId} — changes preserved on branch ${wt.branch}: ${reason}`);
      // Don't mark as merged — cleanupWorktree will preserve the branch. A
      // caller that sends a conflict back to its worker keeps the folder,
      // where the worker settles it (server/handler-events.ts).
      if (!(conflicted.length && opts.keepOnConflict)) await cleanupWorktreeNow(agentId);
      return { merged: false, files: fileCount, error: `Merge failed (changes preserved on branch ${wt.branch}): ${reason}`, ...(conflicted.length ? { conflicted } : {}) };
    }
  } catch (e) {
    logger.warn(`[worktree] Merge failed: ${(e as Error).message}`);
    await cleanupWorktreeNow(agentId);
    return { merged: false, files: 0, error: (e as Error).message };
  }
}

/**
 * A run that left its agent branch for a branch of its own (its brief said
 * "work on improve/x") is not merged: its branch is the result, and the
 * user or the chat that spawned it decides what lands. Before, the merge took
 * the untouched agent branch, merged nothing, and logged "Merged 9 files from
 * field-agent-1 into main"; first it committed the run's uncommitted scratch
 * files onto the run's branch as "automated changes" (2026-12-11).
 *
 * A clean worktree is removed (its empty agent branch with it). One with
 * uncommitted files, or a detached HEAD whose commits no branch holds, stays
 * on disk and the result says where.
 */
async function keepRunsOwnBranch(agentId: string, wt: NonNullable<ReturnType<typeof activeWorktrees.get>>, onBranch: string) {
  const detached = onBranch === "HEAD";
  const dirty = await gitAsync(["status", "--porcelain"], wt.path) !== "";
  if (detached && !dirty && await onlyLookedAtABranch(wt)) {
    // A reviewer checked out the branch it reads (2026-12-12): nothing here
    // is the run's own, so there is nothing to keep and nothing failed.
    // Before, its run read "failed" with "Run: git merge" for work that was
    // another run's, already on its branch.
    logger.info(`[worktree] ${agentId} ended on a detached HEAD a branch already holds, with nothing of its own: nothing to merge`);
    wt.mergedSuccessfully = true;
    await cleanupWorktreeNow(agentId);
    return { merged: true, files: 0 };
  }
  const files = (await gitAsync(["diff", "--name-only", `${wt.baseBranch}...HEAD`], wt.path)).split("\n").filter(Boolean).length;
  const where = detached ? `a detached HEAD in ${wt.path}` : `branch ${onBranch}`;
  const left = dirty || detached ? ` The worktree stays at ${wt.path}${dirty ? ": it has uncommitted files" : ""}.` : "";
  logger.info(`[worktree] Not merging ${agentId}: its work is on ${where}, not ${wt.branch}`);
  if (dirty || detached) {
    activeWorktrees.delete(agentId);
  } else {
    wt.mergedSuccessfully = true; // nothing on the agent branch to keep
    await cleanupWorktreeNow(agentId);
  }
  return { merged: false, files, keptOnBranch: detached ? undefined : onBranch, error: `not merged into ${wt.baseBranch}: the work is on ${where}, which the run made itself.${left}` };
}

/** The worktree's HEAD is a commit some branch already holds, and its own
 *  agent branch carries nothing past the base: the run made no commit. */
async function onlyLookedAtABranch(wt: NonNullable<ReturnType<typeof activeWorktrees.get>>): Promise<boolean> {
  const holders = await gitAsync(["for-each-ref", "--contains", "HEAD", "--format=%(refname)", "refs/heads/"], wt.path);
  if (!holders.trim()) return false;
  return await gitAsync(["rev-list", "--count", `${wt.baseBranch}..${wt.branch}`], wt.path) === "0";
}

/** Have git delete the worktree's folder where it stands: the path for a
 *  folder that could not be moved aside first. */
async function removeWorktreeInPlace(agentId: string, wt: { path: string; repoRoot: string }): Promise<void> {
  try { await gitAsync(worktreeRemoveArgs(wt.path), wt.repoRoot); }
  catch (e) {
    // Gone already is fine. A copy git could not delete stays in Temp and the
    // next build has to work around it: say so, never "Cleaned up".
    if (existsSync(wt.path)) {
      logger.warn(`[worktree] ${agentId} could not be removed and is still on disk at ${wt.path}: ${(e as Error).message.split("\n")[0]}`);
      // Git let it go and something held the delete: end what the worker left
      // running in the folder and try again (its junctions were unlinked above).
      if (!existsSync(join(wt.path, ".git"))) {
        void removeWorktreeFolder(wt.path, (reason) => logger.warn(`[worktree] ${wt.path} is still on disk: ${reason}`), (line) => logger.info(`[worktree] ${line}`));
      }
    }
  }
}

/**
 * Before an unmerged worktree is deleted, its uncommitted files go onto its
 * branch, which is kept: a worker cancelled, failed or stopped mid-edit keeps
 * every file it wrote, and a later worker can carry on from the branch. Every
 * delete of a worker's folder comes here, so no caller has to remember to
 * commit first (two did not when their own commit failed, 2026-12-13). False
 * when the files could not be committed: the folder then stays on disk, and
 * the next boot's recovery finds it (worktree-recovery.ts).
 */
async function commitUncommittedWork(agentId: string, wt: { path: string; branch: string }): Promise<boolean> {
  // No folder, or one git no longer links (its .git file is gone): nothing
  // there is a commit git could make.
  if (!existsSync(join(wt.path, ".git"))) return true;
  try {
    if (!await gitAsync(["status", "--porcelain"], wt.path)) return true;
    await gitAsync(["add", "-A"], wt.path);
    await commitWithFallbackIdentity(["-m", `Agent ${agentId}: work in progress, kept when its worktree was removed`], wt.path);
    logger.info(`[worktree] Committed ${agentId}'s uncommitted work to ${wt.branch} before removing its worktree`);
    return true;
  } catch (e) {
    logger.warn(`[worktree] ${agentId}'s uncommitted work could not be committed, so its worktree stays at ${wt.path}: ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
}

/** Remove worktree. Only deletes branch if merge succeeded. Waits for any
 *  other change to the same repository first (repo-git-queue.ts). */
export function cleanupWorktree(agentId: string): Promise<void> {
  const wt = activeWorktrees.get(agentId);
  if (!wt) return Promise.resolve();
  return oneGitChangeAtATime(wt.repoRoot, () => cleanupWorktreeNow(agentId));
}

async function cleanupWorktreeNow(agentId: string): Promise<void> {
  const wt = activeWorktrees.get(agentId);
  if (!wt) return;
  if (!ownsWorktree(wt)) {
    logger.warn(`[worktree] Ownership changed for ${agentId}; preserving worktree`);
    activeWorktrees.delete(agentId);
    return;
  }

  // Drop the shared node_modules junctions BEFORE `git worktree remove --force`
  // so the recursive delete can't traverse into the parent repo's real deps.
  const stuck = await unlinkSharedJunctions(wt.path);
  if (stuck.length) {
    logger.error(`[worktree] Refusing to remove ${agentId}: live node_modules junction(s) still present (${stuck.join(", ")}). Worktree left on disk to protect the parent node_modules.`);
    activeWorktrees.delete(agentId);
    return;
  }
  if (!wt.mergedSuccessfully && !await commitUncommittedWork(agentId, wt)) {
    activeWorktrees.delete(agentId);
    return;
  }

  forgetWorktreeOwnership(wt);
  // Moved aside and deleted in the background where it can be: git deleting
  // the copy's files here held the server for seconds (worktree-set-aside.ts).
  if (!await removeWorktreeAside(wt.path, wt.repoRoot)) await removeWorktreeInPlace(agentId, wt);

  // Only delete branch if merge was successful — preserve it on conflict so user can resolve
  if (wt.mergedSuccessfully) {
    try { await gitAsync(["branch", "-D", wt.branch], wt.repoRoot); } catch { /* already merged/deleted */ }
  } else {
    logger.info(`[worktree] Preserving branch ${wt.branch} (unmerged changes)`);
  }

  activeWorktrees.delete(agentId);
  if (!existsSync(wt.path)) logger.info(`[worktree] Cleaned up ${agentId}`);
}

/** Cleanup all worktrees on shutdown */
export async function cleanupAllWorktrees(): Promise<void> {
  for (const [id, wt] of activeWorktrees) {
    if (!ownsWorktree(wt)) {
      activeWorktrees.delete(id);
      continue;
    }
    let dirty = "";
    try { dirty = await gitAsync(["status", "--porcelain"], wt.path); } catch {
      logger.warn(`[worktree] Could not inspect ${id} during shutdown; preserving it`);
      continue;
    }
    if (dirty) {
      try {
        await gitAsync(["add", "-A"], wt.path);
        await commitWithFallbackIdentity(["-m", `Checkpoint ${id}: preserve work in progress`], wt.path);
        wt.recovered = true;
        logger.info(`[worktree] Checkpointed dirty worktree ${id} for recovery`);
      } catch (e) {
        logger.warn(`[worktree] Could not checkpoint ${id}; preserving directory: ${(e as Error).message}`);
      }
      continue;
    }
    let integrated = wt.mergedSuccessfully;
    if (!integrated) {
      try {
        await gitAsync(["merge-base", "--is-ancestor", wt.branch, wt.baseBranch], wt.repoRoot);
        integrated = true;
      } catch { /* clean branch still carries unfinished commits */ }
    }
    if (integrated && !wt.recovered) await cleanupWorktree(id);
    else {
      wt.recovered = true;
      logger.info(`[worktree] Preserving clean unmerged worktree ${id} for recovery`);
    }
  }
}

// ── Named worktrees (autopilot) ─────────────────────────────────────────
//
// createWorktree() above derives branch name as `agent/<id>` and is called
// only from the agency delegated-agent path. Autopilot needs a different
// branch prefix (and doesn't want to be subject to the agent- session-id
// path-rewrite logic in tool-execution/). createNamedWorktree() lets the
// caller supply both the map key (name) and the full branch name.

/**
 * Create an isolated worktree with caller-supplied branch name.
 *
 * The returned `branch` is the one actually created. It differs from
 * `branchName` only when an UNMERGED (or checked-out) leftover of that name had
 * to be preserved (see resolveStaleBranchName) — callers must read it rather
 * than assume the name they asked for.
 * Used by autopilot + self-edit + update (which edit the LAX repo itself, so
 * process.cwd() IS that repo) and by auto-build's parallel path (which builds
 * the USER's app in a DIFFERENT repo, inside the long-lived LAX server process
 * where cwd is NOT that repo).
 *
 * `repoRoot` (optional) is the repo this worktree is cut from. When given, EVERY
 * git op that establishes the worktree is anchored to it, and the git-resolved
 * toplevel is STORED in the registry so all downstream lifecycle ops (merge /
 * commit / cleanup — which read `wt.repoRoot` or `wt.path`, never process.cwd())
 * target the SAME repo. When ABSENT the resolution derives from process.cwd()
 * exactly as before, so the LAX-editing callers are byte-identical.
 *
 * After `git worktree add` the new dir has only git-tracked files. Autopilot
 * needs `npm run build` to work, which requires node_modules and (for ari
 * sub-package builds) the prebuilt dist/. We junction both from the parent
 * repo so the build inside the worktree has everything it needs without a
 * full `npm install` per shift.
 */
export async function createNamedWorktree(
  name: string,
  branchName: string,
  repoRoot?: string,
  runId = name,
): Promise<{ path: string; branch: string; baseBranch: string; recovered?: true } | null> {
  let resolvedRoot: string;
  let baseBranch: string;
  try {
    // repoRoot given → the caller's repo (auto-build's user app); absent → the
    // LAX repo the server runs from. Name the discovery cwd explicitly either
    // way — git() no longer falls back to process.cwd() on its own.
    resolvedRoot = await gitAsync("rev-parse --show-toplevel", repoRoot ?? process.cwd());
    baseBranch = await gitAsync("rev-parse --abbrev-ref HEAD", resolvedRoot);
  } catch (e) {
    logger.warn(`[worktree] Failed to resolve named worktree repository: ${(e as Error).message}`);
    return null;
  }
  const recovered = claimRecoveredWorktree({
    name, branch: branchName, runId, repoRoot: resolvedRoot, baseBranch,
  });
  // `recovered`: the tree holds a crashed run's work (worktree-recovery.ts),
  // which the caller may need to say to whoever works in it.
  if (recovered) {
    return { path: recovered.path, branch: recovered.branch, baseBranch: recovered.baseBranch, recovered: true };
  }
  // The table is the whole server's: a name another run holds is not this
  // run's to take. Overwritten, the other run merged or lost work it no
  // longer found (two builds' autobuild-c1, 2026-12-18).
  const holder = activeWorktrees.get(name);
  if (holder && holder.runId !== runId) {
    logger.warn(`[worktree] ${name} is held by another run (${holder.runId}) — refusing it to ${runId}`);
    return null;
  }
  if (!slotFree()) {
    logger.warn(`[worktree] cap reached (${activeWorktrees.size}/${MAX_CONCURRENT_WORKTREES}) — refusing new worktree for ${name}`);
    return null;
  }
  creating++;
  try {
    // Resolve the toplevel of the repo this worktree belongs to. `repoRoot`
    // undefined → cwd (today's behavior); provided → the caller's repo, even
    // when it's a subdir (git normalizes to the toplevel + strips symlinks).
    const wtPath = freeWorktreePath(join(WORKTREE_BASE, name));

    // A leftover branch of this name from an earlier run must not fail the
    // whole creation — reuse the name if merged, side-step it if not.
    const branch = await oneGitChangeAtATime(resolvedRoot, async () => {
      const free = await resolveStaleBranchName(branchName, resolvedRoot);
      await addWorktreeOnNewBranch(resolvedRoot, wtPath, free);
      return free;
    });

    // Share node_modules + ari kernel package node_modules with the parent.
    // Autopilot edits source; the build needs deps that aren't tracked.
    await linkDirectoryInto(join(resolvedRoot, "node_modules"), join(wtPath, "node_modules"));
    // ari kernel sub-packages each have their own node_modules from npm
    // workspaces. Link them too if present, so tsup builds can find typescript.
    try {
      const pkgsDir = join(resolvedRoot, "packages");
      if (existsSync(pkgsDir)) {
        for (const pkg of readdirSync(pkgsDir)) {
          const pkgRoot = join(pkgsDir, pkg);
          if (!statSync(pkgRoot).isDirectory()) continue;
          const srcNm = join(pkgRoot, "node_modules");
          const dstNm = join(wtPath, "packages", pkg, "node_modules");
          await linkDirectoryInto(srcNm, dstNm);
        }
      }
    } catch (e) {
      logger.warn(`[worktree] Failed to link package node_modules: ${(e as Error).message}`);
    }

    const entry = registerWorktreeOwnership(name, {
      path: wtPath,
      branch,
      baseBranch,
      repoRoot: resolvedRoot,
      runId,
      mergedSuccessfully: false,
    }, runId);
    activeWorktrees.set(name, entry);
    logger.info(`[worktree] Created named worktree ${wtPath} on branch ${branch} (base: ${baseBranch}, repo: ${resolvedRoot})`);
    return { path: wtPath, branch, baseBranch };
  } catch (e) {
    logger.warn(`[worktree] Failed to create named worktree ${name}: ${(e as Error).message}`);
    return null;
  } finally { creating--; }
}

/**
 * self_edit rollback record — the operator's escape hatch after a self_edit merge.
 *
 * Why: self_edit's gates run on the worktree branch, then the worktree merges
 * into main. The merge can combine the worktree with main commits no gate ever
 * saw, and the post-merge re-gate (in sandbox.ts) only catches a
 * broken BUILD. If the merged code boots but misbehaves at runtime, the operator
 * needs a one-command revert. We persist the pre/post SHA of the last self_edit
 * merge so revertLastMerge() can undo it by a new commit, and surface a
 * one-time boot notice so the operator knows the hatch exists.
 */

import { runMergeStep } from "../agency/merge-undo.js";
import { recordWorkerMerge } from "../agency/merge-ledger.js";
import type { MergeLanding } from "../agency/worktree-lifecycle.js";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { composeGitArgs, execGitSync } from "../git-safety.js";
import { getLaxDir } from "../lax-data-dir.js";
import { getBranchHead, revertBranchTo, runRepoBuildAsync } from "../agency/worktree.js";
import { BUILD_TIMEOUT_MS } from "./sandbox-gates.js";
import { gateDetailTail } from "./gate-detail-tail.js";

import { createLogger } from "../logger.js";
const logger = createLogger("self-edit.rollback");

export interface MergeRecord {
  preSha: string;
  postSha: string;
  baseBranch: string;
  repoRoot: string;
  files: number;
  ts: string;
  surfaced: boolean;
  /** True from merge until a server boot confirms the merged code binds. A
   *  still-pending record at boot (with bootAttempts ≥ 1) means a prior boot
   *  attempt loaded the merge and never bound — i.e. it crashed on boot. */
  bootPending: boolean;
  /** Boots that have ATTEMPTED to confirm this merge. 0 = merge recorded, not
   *  yet booted into; ≥ 1 = a boot tried and (if still pending) didn't bind. */
  bootAttempts: number;
  landingPending?: boolean;
  previousRecord?: MergeRecord;
  /** The merge's entry in the worker-merge ledger (agency/merge-ledger.ts),
   *  under which it is undone by a new commit. */
  ledgerId?: string;
}

/** Resolved at call time so LAX_DATA_DIR relocation (tests, CI) is honored. */
function recordPath(): string {
  return join(getLaxDir(), "last-self-edit-merge.json");
}

function writeMergeRecord(record: MergeRecord): void {
  const path = recordPath();
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, JSON.stringify(record, null, 2), { mode: 0o600 });
  const file = openSync(temporary, "r+");
  try { fsyncSync(file); } finally { closeSync(file); }
  renameSync(temporary, path);
}

/** Persist the last self_edit merge (pre/post SHA) for the revert hatch. The
 *  merge starts boot-pending: the next server boot must confirm it binds. */
export function recordMerge(rec: Omit<MergeRecord, "surfaced" | "bootPending" | "bootAttempts">): void {
  try {
    const full: MergeRecord = { ...rec, surfaced: false, bootPending: true, bootAttempts: 0, landingPending: false };
    writeMergeRecord(full);
  } catch (e) {
    logger.warn(`[self-edit.rollback] Failed to record merge: ${(e as Error).message}`);
  }
}

/**
 * Record a self_edit merge that landed: for the boot guard (recordMerge) and
 * in the worker-merge ledger, where the owner undoes it by a new commit from
 * Settings → Security → Worker merges, as a code worker's merge is undone.
 */
export function recordLandedSelfEdit(
  base: { repoRoot: string; baseBranch: string; sha: string },
  merge: { files: number; landed?: MergeLanding },
  name: string,
  task: string,
): void {
  recordMerge({
    preSha: base.sha,
    postSha: getBranchHead(base.repoRoot, base.baseBranch),
    baseBranch: base.baseBranch,
    repoRoot: base.repoRoot,
    files: merge.files,
    ts: new Date().toISOString(),
    ...(merge.landed ? { ledgerId: recordWorkerMerge(name, merge.landed, `self_edit: ${task}`).agentId } : {}),
  });
}

export function prepareUpdateMerge(rec: Omit<MergeRecord, "surfaced" | "bootPending" | "bootAttempts">): void {
  const previousRecord = readLastMerge() || undefined;
  writeMergeRecord({ ...rec, surfaced: false, bootPending: true, bootAttempts: 1, landingPending: true, previousRecord });
}

export function cancelPreparedUpdateMerge(preSha: string): void {
  const record = readLastMerge();
  if (!record?.landingPending || record.preSha !== preSha) return;
  if (record.previousRecord) writeMergeRecord(record.previousRecord);
  else rmSync(recordPath(), { force: true });
}

/** Read the last self_edit merge record, or null if missing/corrupt. */
export function readLastMerge(): MergeRecord | null {
  try {
    return JSON.parse(readFileSync(recordPath(), "utf-8")) as MergeRecord;
  } catch {
    return null;
  }
}

/** True only if git POSITIVELY reports uncommitted changes (tracked or staged)
 *  in the repo working tree. Returns false when cleanliness can't be determined
 *  (bad repo, git missing): a failed status here means the subsequent
 *  `git reset --hard` would also fail fast without deleting anything, so we don't
 *  block the normal revert path on an inconclusive check. */
function repoWorkingTreeDirty(repoRoot: string): boolean {
  try {
    const out = execGitSync(composeGitArgs("status --porcelain"), {
      cwd: repoRoot,
      encoding: "utf-8",
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Manual undo of the last self_edit merge: a new commit that puts its files
 * back (agency/merge-undo.ts), as a code worker's merge is undone. A hard
 * reset to the pre-merge commit threw away every commit made after it
 * (worker parity audit, gap 21). Refused, with the reason, when later work
 * changed the same files.
 */
export function revertLastMerge(): { ok: boolean; detail: string } {
  const rec = readLastMerge();
  if (!rec) return { ok: false, detail: "no self_edit merge recorded" };
  if (!rec.ledgerId) return { ok: false, detail: `this merge was recorded before undo by commit; take it out with: git revert -m 1 ${rec.postSha.slice(0, 12)}` };
  try {
    const step = runMergeStep(rec.ledgerId, "undo");
    return { ok: true, detail: step.text };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}

/**
 * Called once the server confirms it bound (from the listen callback). Clears
 * the boot-pending flag on the last merge so the next boot's crashed-merge guard
 * knows the merged code booted. Best-effort; no-op when nothing is pending.
 */
export function confirmMergeBoot(): void {
  try {
    const rec = readLastMerge();
    if (!rec || !rec.bootPending) return;
    rec.bootPending = false;
    writeFileSync(recordPath(), JSON.stringify(rec, null, 2), { mode: 0o600 });
    logger.info(`[self-edit.rollback] merged code booted successfully (${rec.postSha.slice(0, 8)}) — boot-pending cleared`);
  } catch (e) {
    logger.warn(`[self-edit.rollback] Failed to confirm merge boot: ${(e as Error).message}`);
  }
}

/** Ends a record's watch: a prepared landing hands back the record it replaced. */
function settleRecord(rec: MergeRecord): void {
  rec.bootPending = false;
  rec.surfaced = true;
  if (rec.landingPending) {
    if (rec.previousRecord) writeMergeRecord(rec.previousRecord);
    else rmSync(recordPath(), { force: true });
  } else writeMergeRecord(rec);
}

/**
 * Why the guard must not reset the branch, or null when it is still on the
 * merge it watches. Once the branch has moved off the merge (a pull, a later
 * update, a manual reset) the code that failed to boot is no longer what runs,
 * and resetting to the pre-merge commit would throw away everything since.
 */
function branchMovedOffMerge(rec: MergeRecord): string | null {
  let head: string;
  try { head = getBranchHead(rec.repoRoot, rec.baseBranch); }
  catch (e) { return `cannot read ${rec.baseBranch}: ${(e as Error).message.slice(0, 200)}`; }
  if (head === rec.postSha) return null;
  return `${rec.baseBranch} is on ${head.slice(0, 8)}, not the merge ${rec.postSha.slice(0, 8)}`;
}

/**
 * Boot-time crashed-merge guard — the runtime half of the merge safety net.
 *
 * The post-merge re-gate only proves the merged tree BUILDS, not that it BOOTS.
 * A merge that compiles but crashes on startup would otherwise brick every
 * restart until a human ran revertLastMerge(). This closes that gap:
 *
 *   - A merge record starts bootPending with bootAttempts=0.
 *   - The FIRST boot after a merge legitimately starts pending (it binds later,
 *     in the listen callback, which calls confirmMergeBoot). So we don't revert
 *     on the first attempt — we just record the attempt and let it try.
 *   - If a LATER boot still finds it pending with bootAttempts ≥ 1, the prior
 *     attempt loaded the merge and never bound → it crashed on boot → we revert
 *     the base branch to the pre-merge SHA and rebuild (so both `tsx src` and
 *     `node dist` runs pick up the good code on the next boot), then clear the
 *     pending flag.
 *   - It resets only a branch still on the merge (postSha). If the branch has
 *     moved since (a pull, a later update), the record is cleared and nothing
 *     is reset: the reset would discard every commit after the merge.
 *
 * The merge commit (postSha) is logged so the operator can redo it if the revert
 * was unwanted. Entirely best-effort: it must never throw out of the boot path.
 * Known limit: a merge that throws at module-IMPORT time (before this runs) can
 * still take the process down before the guard executes — the re-gate build is
 * the first line of defense for that; this handles bind/startup-time crashes.
 */
export async function revertPendingMergeIfCrashed(): Promise<{ reverted: boolean; detail: string } | null> {
  try {
    const rec = readLastMerge();
    if (!rec || !rec.bootPending) return null;

    if ((rec.bootAttempts ?? 0) >= 1) {
      // Refuse to hard-reset over uncommitted work. A boot can fail to bind for
      // reasons unrelated to the merge (reserved/duplicate port, AV quarantine),
      // and revertBranchTo() runs `git reset --hard`, which would discard the
      // operator's uncommitted changes along with the merge on such a false
      // positive. Leave the record pending so a later CLEAN boot — or a manual
      // revertLastMerge() after the operator saves their work — still handles it.
      if (repoWorkingTreeDirty(rec.repoRoot)) {
        logger.warn(
          [
            `─────────────────────────────────────────────`,
            `self_edit merge ${rec.postSha.slice(0, 8)} did NOT bind on the last boot, but the`,
            `working tree has UNCOMMITTED changes — AUTO-REVERT SKIPPED to avoid data loss.`,
            `  merged: ${rec.ts}   files: ${rec.files}   base: ${rec.baseBranch}`,
            `  If this merge is bad: commit your work, then undo it from Settings → Security → Worker merges.`,
            `─────────────────────────────────────────────`,
          ].join("\n"),
        );
        return { reverted: false, detail: "auto-revert skipped: working tree dirty (uncommitted changes preserved)" };
      }
      const moved = branchMovedOffMerge(rec);
      if (moved) {
        logger.warn(`[self-edit.rollback] merge ${rec.postSha.slice(0, 8)} did not bind on the last boot, but ${moved} — auto-revert skipped, record cleared`);
        settleRecord(rec);
        return { reverted: false, detail: `auto-revert skipped: ${moved}` };
      }
      logger.warn(
        [
          `─────────────────────────────────────────────`,
          `self_edit merge ${rec.postSha.slice(0, 8)} did NOT bind on the last boot — AUTO-REVERTING`,
          `  merged: ${rec.ts}   files: ${rec.files}   base: ${rec.baseBranch}`,
          `  to redo it later: git reset --hard ${rec.postSha.slice(0, 12)}`,
          `─────────────────────────────────────────────`,
        ].join("\n"),
      );
      const revert = revertBranchTo(rec.repoRoot, rec.baseBranch, rec.preSha);
      // Rebuild so dist matches the reverted source — `npm start` runs from dist,
      // so a source-only revert would leave it running the bad build.
      let detail = revert.ok ? `reverted ${rec.baseBranch} to ${rec.preSha.slice(0, 8)}` : `revert FAILED: ${revert.detail}`;
      if (revert.ok) {
        const rebuilt = await runRepoBuildAsync(rec.repoRoot, BUILD_TIMEOUT_MS);
        detail += rebuilt.ok ? "; rebuilt" : `; rebuild FAILED: ${gateDetailTail(rebuilt.detail, 200)}`;
      }
      settleRecord(rec);
      return { reverted: revert.ok, detail };
    }

    // First boot into this merge — record the attempt and let it try to bind.
    rec.bootAttempts = (rec.bootAttempts ?? 0) + 1;
    writeFileSync(recordPath(), JSON.stringify(rec, null, 2), { mode: 0o600 });
    return null;
  } catch (e) {
    logger.warn(`[self-edit.rollback] crashed-merge guard failed: ${(e as Error).message}`);
    return null;
  }
}

/**
 * One-time boot notice. If a self_edit merge was recorded and not yet surfaced,
 * warn the operator (post SHA, when, file count) and how to revert, then mark it
 * surfaced so the banner fires exactly once. No-op + best-effort otherwise.
 */
export function surfaceUnacknowledgedMerge(): void {
  try {
    const rec = readLastMerge();
    if (!rec || rec.surfaced) return;
    logger.warn(
      [
        `─────────────────────────────────────────────`,
        `self_edit merged into ${rec.baseBranch} (${rec.postSha.slice(0, 8)})`,
        `  when: ${rec.ts}   files: ${rec.files}`,
        `  If the app is misbehaving since this merge, revert it:`,
        `  undo it from Settings → Security → Worker merges (a new commit; nothing after it is lost).`,
        `─────────────────────────────────────────────`,
      ].join("\n"),
    );
    rec.surfaced = true;
    writeFileSync(recordPath(), JSON.stringify(rec, null, 2), { mode: 0o600 });
  } catch (e) {
    logger.warn(`[self-edit.rollback] Failed to surface merge notice: ${(e as Error).message}`);
  }
}

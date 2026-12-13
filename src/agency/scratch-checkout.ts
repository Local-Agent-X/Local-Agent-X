/**
 * Scratch checkouts: a checkout of any commit or branch of a repository,
 * made for the agent by the `scratch_checkout` tool, so it can run a test suite on
 * `main`, put several branches together, or try something, without touching
 * the user's own folder.
 *
 * The agent made these with `git worktree add` in the shell, into folders
 * nothing in the app knew of: on 2026-12-13 five sat in the user's home folder
 * and the worktree base, one with its node_modules linked into the real
 * checkout's. The shell now refuses `git worktree add` and names this tool
 * (security/layer/shell-command-rule-table.ts).
 *
 * A scratch checkout lives in the worktree base and belongs to the chat that
 * made it, in this process: it is marked in use, so the boot sweeps pass over
 * it, and the chat may write there. It ends when the agent removes it, which
 * is refused while removing it would lose work. One still there after a
 * restart is judged by the boot sweep like any other leftover: removed when
 * that loses nothing, kept and reported to the user otherwise
 * (worktree-unowned.ts).
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import type { SecurityLayer } from "../security/index.js";
import { branchesBeingCut, git, markCheckoutInUse, releaseCheckout, WORKTREE_BASE } from "./worktree-core.js";
import { removeListedWorktree, whatRemovingLoses } from "./worktree-unowned.js";

export interface ScratchCheckout {
  path: string;
  repoRoot: string;
  /** What was asked for, and the commit it named then. */
  ref: string;
  commit: string;
  /** The branch cut for it, or null for a detached checkout. */
  branch: string | null;
  createdAt: string;
}

const bySession = new Map<string, ScratchCheckout[]>();

type Access = Pick<SecurityLayer, "addAllowedPath" | "removeAllowedPath">;
let access: Access | null = null;

/** Wired at boot with the chat's security layer, so a chat may write in the
 *  checkouts it made. */
export function wireScratchCheckoutAccess(security: Access | null): void { access = security; }

export function scratchCheckoutsOf(sessionId: string): ScratchCheckout[] {
  return [...(bySession.get(sessionId) ?? [])];
}

export type CreateResult = { ok: true; checkout: ScratchCheckout } | { ok: false; error: string };

/** Check out `ref` of the repository `repoDir` is in, detached or on a new `branch`. */
export function createScratchCheckout(opts: { sessionId: string; repoDir: string; ref?: string; branch?: string }): CreateResult {
  let repoRoot: string;
  try { repoRoot = git(["rev-parse", "--show-toplevel"], opts.repoDir); }
  catch { return { ok: false, error: `${opts.repoDir} is not inside a git repository.` }; }
  const ref = opts.ref?.trim() || "HEAD";
  let commit: string;
  try { commit = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repoRoot); }
  catch { return { ok: false, error: `${ref} names no commit in ${repoRoot}.` }; }
  const branch = opts.branch?.trim() || null;
  if (branch) {
    try { git(["check-ref-format", "--branch", branch], repoRoot); }
    catch { return { ok: false, error: `${branch} is not a valid branch name.` }; }
    try { git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot); return { ok: false, error: `Branch ${branch} already exists: name a new one, or check it out by passing it as ref without branch.` }; }
    catch { /* free */ }
  }
  const path = join(WORKTREE_BASE, `checkout-${randomBytes(4).toString("hex")}`);
  markCheckoutInUse(path);
  if (branch) branchesBeingCut.add(branch);
  try {
    git(["worktree", "add", ...(branch ? ["-b", branch] : ["--detach"]), path, commit], repoRoot);
  } catch (e) {
    releaseCheckout(path);
    return { ok: false, error: `git could not make the checkout: ${(e as Error).message.split("\n")[0]}` };
  } finally {
    if (branch) branchesBeingCut.delete(branch);
  }
  const checkout: ScratchCheckout = { path, repoRoot: resolve(repoRoot), ref, commit, branch, createdAt: new Date().toISOString() };
  bySession.set(opts.sessionId, [...(bySession.get(opts.sessionId) ?? []), checkout]);
  access?.addAllowedPath(path, opts.sessionId);
  return { ok: true, checkout };
}

const samePath = (a: string, b: string): boolean => {
  const n = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return n(a) === n(b);
};

export type RemoveResult = { ok: true } | { ok: false; error: string };

/** Remove one of this chat's checkouts, unless that would lose work. */
export async function removeScratchCheckout(sessionId: string, path: string): Promise<RemoveResult> {
  const mine = bySession.get(sessionId) ?? [];
  const checkout = mine.find((c) => samePath(c.path, path));
  if (!checkout) return { ok: false, error: `${path} is not a checkout this chat made with the checkout tool.` };
  if (existsSync(checkout.path)) {
    let loses: string | null;
    try { loses = await whatRemovingLoses(checkout.path); }
    catch (e) { return { ok: false, error: `git could not read the checkout: ${(e as Error).message.split("\n")[0]}` }; }
    if (loses) {
      return { ok: false, error: `Not removed: ${loses}. Commit what you want to keep on a branch (git switch -c <name>, then commit), or discard it, then remove the checkout again.` };
    }
    const failed = await removeListedWorktree(checkout.path, checkout.repoRoot);
    if (failed) return { ok: false, error: `Not removed: ${failed}.` };
  }
  releaseCheckout(checkout.path);
  access?.removeAllowedPath(checkout.path, sessionId);
  bySession.set(sessionId, mine.filter((c) => c !== checkout));
  return { ok: true };
}

/** Test seam. */
export function _resetScratchCheckoutsForTest(): void {
  for (const list of bySession.values()) for (const c of list) releaseCheckout(c.path);
  bySession.clear();
  access = null;
}

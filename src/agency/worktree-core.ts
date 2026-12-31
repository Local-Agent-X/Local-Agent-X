/**
 * Shared internals for the worktree modules: the git runner, the in-memory
 * registry of active worktrees, and the temp base path. Imported by every
 * sibling worktree module so they all read/write the SAME registry.
 */

import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";

import { createLogger } from "../logger.js";
import { composeGitArgs, execGitSync, gitChildEnv, gitExecutable, HARNESS_COMMIT_IDENTITY, isNoGitIdentity, refuseGitElsewhere } from "../git-safety.js";
import { killProcessTree } from "../process-tree-kill.js";

export const logger = createLogger("agency.worktree");

export interface WorktreeEntry {
  path: string;
  branch: string;
  baseBranch: string;  // The branch we'll merge back to (captured at creation)
  repoRoot: string;
  runId?: string;
  mergedSuccessfully: boolean;
  /** Durable ownership fence. Optional only for legacy/test-seeded entries. */
  ownerToken?: string;
  ownerGeneration?: number;
  /** Recovered entries survive process shutdown until their operation resumes. */
  recovered?: boolean;
}

/** Where this process makes its worktrees: one folder per LAX instance,
 *  never shared by two processes. The instance on the default data dir uses
 *  `%TEMP%/lax-worktrees`; one on a data dir of its own (an isolated server, a
 *  boot check, an eval) uses `<data dir>/worktrees`, so its checkouts go with
 *  its data and never mix with the live app's: two of a deleted eval's checkouts
 *  sat in the live app's folder pointing at a repository that no longer existed
 *  (2026-12-13). LAX_WORKTREE_BASE overrides both: the unit suite sets it,
 *  because its build-engine test cleared `autobuild-c1..c3` by name and deleted
 *  a running build's chunk 3 (2026-11-22). */
export function worktreeBaseFor(env: NodeJS.ProcessEnv, home = homedir(), tmp = tmpdir()): string {
  if (env.LAX_WORKTREE_BASE) return env.LAX_WORKTREE_BASE;
  const dataDir = env.LAX_DATA_DIR;
  const key = (p: string): string => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  if (dataDir && key(dataDir) !== key(join(home, ".lax"))) return join(dataDir, "worktrees");
  return join(tmp, "lax-worktrees");
}
export const WORKTREE_BASE = worktreeBaseFor(process.env);
export const activeWorktrees = new Map<string, WorktreeEntry>();
/** Recovered work is quarantined here until its exact durable run resumes. */
export const pendingRecoveredWorktrees = new Map<string, WorktreeEntry>();
/** Branches cut for a worktree that git has not checked out yet. Such a branch
 *  sits at its start commit, so it reads as merged and not checked out: the
 *  merged-branch sweep must pass over it until the worktree holds it. */
export const branchesBeingCut = new Set<string>();

/** Checkouts in the worktree base this process is using that carry no
 *  ownership record (the merge gate's base checkout, the agent's scratch
 *  checkouts): the boot sweeps pass over them while they are in use. Another
 *  process never shares this base (see WORKTREE_BASE), so in-process is enough. */
const checkoutsInUse = new Set<string>();
const checkoutKey = (path: string): string => {
  const p = resolve(path);
  return process.platform === "win32" ? p.toLowerCase() : p;
};
export function markCheckoutInUse(path: string): void { checkoutsInUse.add(checkoutKey(path)); }
export function releaseCheckout(path: string): void { checkoutsInUse.delete(checkoutKey(path)); }
export function checkoutIsInUse(path: string): boolean { return checkoutsInUse.has(checkoutKey(path)); }

/**
 * Generous global cap on concurrent worktrees, as a cross-source safety
 * backstop: each worktree is a full repo copy, and the agent/self-edit/update/
 * autopilot paths all create them from different entry points with no single
 * combined limit. The default (12) only trips on a runaway — the legitimate
 * max is ~agent-lane-cap(5) + self-edit(1) + update(1) + autopilot headroom.
 */
export const MAX_CONCURRENT_WORKTREES = Number(process.env.LAX_MAX_WORKTREES) || 12;
export const MAX_PENDING_RECOVERED_WORKTREES = MAX_CONCURRENT_WORKTREES * 4;

/** True while there's room under the global cap to create another worktree. */
export function worktreeSlotAvailable(): boolean {
  return activeWorktrees.size < MAX_CONCURRENT_WORKTREES;
}

/**
 * Release a worktree's registry slot WITHOUT touching disk. For fail/held
 * paths that deliberately preserve the branch + directory for inspection
 * (uncommitted surgeon changes live only in the worktree dir): the entry
 * counts against MAX_CONCURRENT_WORKTREES, so leaking it on every failure
 * would brick all worktree creation after the cap's worth of failed runs.
 * No-op if the entry is already gone (e.g. cleanupWorktree ran).
 */
export function releaseWorktreeSlot(name: string): void {
  if (activeWorktrees.delete(name)) {
    logger.info(`[worktree] released registry slot for ${name} (branch + dir left on disk)`);
  }
}

/** Hard ceiling on a single git invocation, shared by both runners. */
const GIT_TIMEOUT_MS = 30_000;

/**
 * Hard ceiling on buffered git output, per stream, for {@link gitAsync}.
 *
 * Sync git() is bounded by execFileSync's 1 MiB default maxBuffer — past it the
 * child is killed and the call throws ENOBUFS. The async twin must stay bounded
 * for the same reason (getMergeDeltaDiff asks for whole-branch diffs, so an
 * unbounded accumulator is a real memory risk on the largest-output call here),
 * just less meanly: 8 MiB admits real diffs the 1 MiB sync limit rejected.
 *
 * Over the cap this THROWS rather than keeping a bounded tail the way the build
 * runners do. Build output is prose a human reads; git output here is PARSED —
 * rev-parse SHAs, `status --porcelain` lines, the diff the refutation gate
 * scrutinizes. Silently truncating that would let a gate pass on content it
 * never saw, which is strictly worse than a loud failure the callers already
 * handle (getMergeDeltaDiff fails open; the rest propagate).
 */
export const GIT_OUTPUT_CAP = 8 * 1024 * 1024;

/**
 * The argv that removes a worktree folder. On Windows git refuses paths past
 * 260 characters unless core.longpaths is on, and a build worktree's
 * node_modules goes far past that: the removal failed with "Filename too long"
 * and left the whole copy in Temp (desktop log, 2026-11-22). Git on other
 * platforms has no such limit and ignores the setting.
 */
export function worktreeRemoveArgs(path: string): string[] {
  return ["-c", "core.longpaths=true", "worktree", "remove", path, "--force"];
}

/**
 * Clear git's "modified" mark from tracked files whose content is what HEAD
 * holds. Git records a file's size at checkout and counts a size change as a
 * modification without reading the file, so a file rewritten with the same
 * content in other line endings (a generated map written with LF where an
 * autocrlf checkout wrote CRLF) reads as modified in `git status`, though
 * `git diff` shows nothing; `update-index --refresh` keeps the mark. `git add`
 * of such a file stages nothing and records its new size. A file whose
 * content really changed is left exactly as it is.
 */
export async function reRecordUnchangedFiles(cwd: string): Promise<void> {
  const listed = (await gitAsync(["diff-index", "--name-only", "-z", "HEAD"], cwd)).split("\0").filter(Boolean);
  if (listed.length === 0) return;
  const real = new Set((await gitAsync(["diff", "--name-only", "-z", "--no-ext-diff", "HEAD"], cwd)).split("\0").filter(Boolean));
  const unchanged = listed.filter((f) => !real.has(f));
  if (unchanged.length > 0) await gitAsync(["add", "--", ...unchanged], cwd);
}

/** The branch a request named, or the `<branch>-N` createNamedWorktree cut in
 *  its place when an unmerged leftover held the name (resolveStaleBranchName in
 *  worktree-names.ts): a crashed run that had side-stepped to
 *  `autobuild/c3-14` is the same run's worktree when it asks for `autobuild/c3`
 *  again (claimRecoveredWorktree, which still requires the run id to match). */
export function sameBranchFamily(kept: string, requested: string): boolean {
  if (kept === requested) return true;
  return kept.startsWith(`${requested}-`) && /^\d+$/.test(kept.slice(requested.length + 1));
}

/** The one place a string command is split into argv, for both runners. */
function toArgv(args: string[] | string): string[] {
  return Array.isArray(args) ? args : args.split(/\s+/).filter(Boolean);
}

/**
 * Run git with an explicit args array via execFileSync (no shell).
 *
 * The previous implementation used `execSync(\`git ${cmd}\`)` which spawns
 * through cmd.exe on Windows and intermittently failed with
 * `spawnSync C:\\WINDOWS\\system32\\cmd.exe ENOENT` when the inherited
 * environment was missing ComSpec / SystemRoot. execFileSync calls git
 * directly with explicit env passthrough — no shell, no env-dependent
 * lookup, no quoting concerns.
 *
 * `cwd` is REQUIRED and must name the intended repo/worktree. It used to
 * default to `process.cwd()`, which — when the app runs from a user's live dev
 * checkout — silently pointed repo-global mutations (worktree prune, branch
 * delete) at that checkout instead of the app's own %TEMP% worktree base,
 * destroying it. Every call site now names its target explicitly; a caller that
 * genuinely wants the ambient repo passes `process.cwd()` on purpose.
 *
 * execFileSync ends a timed-out or over-limit call by killing its own child
 * and nothing under it, so it runs through {@link execGitSync}: the child is
 * the git doing the work, not Git for Windows' launcher, and what that git
 * started (a hook, and what the hook runs) is killed after it.
 */
export function git(args: string[] | string, cwd: string): string {
  const argv = toArgv(args);
  try {
    return execGitSync(composeGitArgs(argv), {
      cwd,
      encoding: "utf-8",
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    }).trim();
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`git ${argv.join(" ")} failed: ${err.stderr || err.message}`);
  }
}

/**
 * Run a git command that writes a commit (`commit`, or a `merge` that is not a
 * fast-forward) in `cwd`, under the repo's identity or, where git has none,
 * the harness's own (git-safety.ts). A project the agent made has no identity
 * and the Windows cage's account never sees a global one. Every such command
 * goes through here (worktree-git-safety.test.ts scans for one that does not):
 * the fallback used to be written at each site, and the merge that brings a
 * chunk's branch up to date had none, so two reviewed chunks of a parallel
 * build could not land once an earlier one had (2026-11-26).
 */
export async function gitWritingCommit(args: string[], cwd: string): Promise<string> {
  try {
    return await gitAsync(args, cwd);
  } catch (e) {
    if (!isNoGitIdentity((e as Error).message)) throw e;
    return gitAsync([...HARNESS_COMMIT_IDENTITY, ...args], cwd);
  }
}

/** `git commit` in `cwd`, under the repo's identity or the harness's own. */
export function commitWithFallbackIdentity(commitArgs: string[], cwd: string): Promise<string> {
  return gitWritingCommit(["commit", ...commitArgs], cwd);
}

/** Commit whatever agent `agentId` left uncommitted in its worktree at `cwd`,
 *  so a merge or a review reads all of its work. */
export async function commitPendingWork(agentId: string, cwd: string): Promise<void> {
  if (!await gitAsync("status --porcelain", cwd)) return;
  await gitAsync("add -A", cwd);
  await commitWithFallbackIdentity(["-m", `Agent ${agentId}: automated changes`], cwd);
}

/**
 * Async twin of {@link git} — same argv, same safety flags, same 30s ceiling,
 * same `git <cmd> failed: <stderr>` rejection, but it awaits the child instead
 * of parking the event loop for its whole lifetime.
 *
 * The sync form runs many invocations back to back (status → rev-parse → diff
 * → …) with nothing between them, so the server stops answering for the sum of
 * every git call in the sequence. The merge-delta readers (files, diff, base
 * info), the worktree lifecycle (create, merge, cleanup) and every commit run
 * on this; {@link git} stays for the modules that are still synchronous —
 * boot-sweep, the ownership records in recovery, and the worktree-state
 * readers whose callers cannot yet await.
 */
export function gitAsync(args: string[] | string, cwd: string): Promise<string> {
  const argv = toArgv(args);
  return new Promise((resolveGit, rejectGit) => {
    refuseGitElsewhere(argv, cwd);
    const child = spawn(gitExecutable(), composeGitArgs(argv), {
      cwd,
      windowsHide: true,
      env: gitChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let overflowed = false;
    let settled = false;
    const fail = (detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectGit(new Error(`git ${argv.join(" ")} failed: ${detail}`));
    };
    // The whole tree, not the child: git runs hooks as its own children. When
    // the child was Git for Windows' launcher, a plain kill ended only the
    // launcher; the real git ran on, streaming and holding the repo folder open
    // after the promise had already failed.
    const timer = setTimeout(() => { timedOut = true; killProcessTree(child, "SIGKILL"); }, GIT_TIMEOUT_MS);
    // setEncoding decodes ACROSS chunk boundaries — a multi-byte character split
    // by a 64 KiB pipe read is held until its remaining bytes arrive. Appending
    // Buffers instead (`stdout += chunk`) decodes each half on its own and turns
    // the character into U+FFFD, corrupting output the callers go on to parse.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // Same shape as the timeout above: flag, kill, and let the close handler do
    // the failing.
    const overflow = () => { overflowed = true; killProcessTree(child, "SIGKILL"); };
    child.stdout.on("data", (chunk: string) => {
      if (overflowed) return;
      stdout += chunk;
      if (stdout.length > GIT_OUTPUT_CAP) overflow();
    });
    child.stderr.on("data", (chunk: string) => {
      if (overflowed) return;
      stderr += chunk;
      if (stderr.length > GIT_OUTPUT_CAP) overflow();
    });
    child.once("error", (e: Error) => fail(e.message));
    // "close", not "exit": it fires once the process has exited AND its output
    // pipes have closed, and the real git holds those pipes too. On "exit" the
    // promise settled while that git was still alive in the repo, and a success
    // could resolve before the last of its output was read.
    child.once("close", (code) => {
      if (overflowed) return fail(`output exceeded the ${GIT_OUTPUT_CAP / (1024 * 1024)} MiB cap`);
      if (timedOut) return fail(`timed out after ${GIT_TIMEOUT_MS}ms`);
      if (code !== 0) return fail(stderr || `exited with code ${code}`);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveGit(stdout.trim());
    });
  });
}

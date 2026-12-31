/**
 * Thin git wrappers for the auto-build loop.
 *
 * Scope is intentionally narrow: read HEAD sha, capture diff against a
 * sha, stage specific paths, create a commit with a message. No branch
 * management, no remotes — the loop expects to run inside a git repo
 * already on the working branch the user wants.
 *
 * All functions are pure-ish wrappers around `git` subprocess calls
 * scoped to `cwd`. Failures bubble up as rejected promises with the
 * stderr text — the loop logs them as halts.
 *
 * The project, its .git config and its hooks are all agent-written, so git
 * runs in the shell cage on the scrubbed env, and the repo config that starts
 * a program is overridden (AGENT_REPO_HARDENING). Code the repo can still
 * start (a clean filter on add) runs inside the cage.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { composeGitArgs, HARNESS_COMMIT_IDENTITY, isNoGitIdentity, refuseGitElsewhere } from "../git-safety.js";
import { awaitSandboxProof, getSandboxMode } from "../sandbox/index.js";
import { runCaged, type CagedRunOptions, type CagedRunOutcome } from "../tools/caged-spawn.js";
import { gitArgv } from "../tools/program-argv.js";
import { ENGINE_STATE_PATTERNS, isEngineStateEntry } from "./engine-state-files.js";

export interface GitRunOptions {
  cwd: string;
  /** Default 30s — most git ops are fast; index sweeps (add/commit) pass
   *  a bigger budget explicitly. */
  timeoutMs?: number;
  /** Variables for this git alone (GIT_INDEX_FILE: an index of the caller's own). */
  env?: Record<string, string>;
  onOutput?: CagedRunOptions["onOutput"];
}

interface GitRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** True when the op was SIGTERM'd by our timeout — the error text must
   *  say so, not dump stderr (live failure: a timed-out `git add .` halted
   *  the build with 3.6MB of CRLF warnings as the "reason"). */
  timedOut: boolean;
}

// Index sweeps over a real project tree (npm install mid-chunk) can beat 30s
// on Windows with AV scanning in the way.
const SWEEP_TIMEOUT_MS = 180_000;

// Repo config that would start a program is overridden: an ext:: transport, a
// pager, a commit signer (the cage hides the signing keys anyway). Hooks and
// an fsmonitor daemon are off in every git the app runs (git-safety.ts).
const AGENT_REPO_HARDENING = [
  "-c", "protocol.ext.allow=never",
  "-c", "commit.gpgSign=false",
  "--no-pager",
];

// The Windows cage runs git as its own account, which owns none of the user's
// repos, so git's ownership check would refuse every one. Elsewhere the check
// stays: a repo another account planted above the project must not be adopted.
const ANY_REPO_OWNER = ["-c", "safe.directory=*"];

function gitUsesWindowsSandboxAccount(): boolean {
  return process.platform === "win32" && getSandboxMode() === "guarded";
}

/** A git run with the loop's hardening, for a caller in auto-build that needs
 *  git plumbing no helper here covers. */
export function harnessGit(args: string[], opts: GitRunOptions): Promise<GitRunResult> {
  return gitRun(args, opts);
}

async function gitRun(args: string[], opts: GitRunOptions): Promise<GitRunResult> {
  // Settled first: whether git runs as the Windows sandbox account decides its args.
  await awaitSandboxProof();
  const winCage = gitUsesWindowsSandboxAccount();
  // composeGitArgs prepends `-c gc.auto=0` so no auto-build op (commit / add /
  // init) can trip Git's auto-gc and prune a shared object store — the single
  // git-spawn seam for this module, so every exported helper inherits it.
  const argv = composeGitArgs([...AGENT_REPO_HARDENING, ...(winCage ? ANY_REPO_OWNER : []), ...args]);
  let outcome: CagedRunOutcome;
  try {
    refuseGitElsewhere(argv, opts.cwd);
    // A timeout kills the whole tree: a git left running would hold
    // .git/index.lock and wedge every later op.
    outcome = await runCaged(gitArgv(argv), { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? 30_000, ...(opts.env ? { env: opts.env } : {}), ...(opts.onOutput ? { onOutput: opts.onOutput } : {}) });
  } catch (e) {
    return { exitCode: null, stdout: "", stderr: (e as Error).message, timedOut: false };
  }
  if (outcome.kind === "exit") return { exitCode: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr, timedOut: false };
  // With no signal to abort it, the run's only other ending is the timeout.
  return { exitCode: null, stdout: "", stderr: "", timedOut: true };
}

/**
 * Commit with the repo's identity, or the loop's own when there is none: the
 * loop's commits are tooling plumbing, not authorship, and the Windows cage's
 * account never sees the user's global identity.
 */
async function commitWithIdentity(commitArgs: string[], opts: GitRunOptions): Promise<GitRunResult> {
  const commit = await gitRun(commitArgs, opts);
  if (commit.exitCode === 0 || !isNoGitIdentity(commit.stderr + commit.stdout)) return commit;
  return gitRun([...HARNESS_COMMIT_IDENTITY, ...commitArgs], opts);
}

/**
 * Human-usable failure text for a git op: a timeout says "timed out"
 * instead of dumping whatever stderr accumulated, and normal failures
 * drop `warning:` noise (CRLF conversion spam on Windows) and cap length
 * so a halt reason stays a sentence, not a megabyte.
 */
export function gitFailText(op: string, r: GitRunResult, timeoutMs?: number): string {
  if (r.timedOut) {
    return `${op} timed out after ${Math.round((timeoutMs ?? 30_000) / 1000)}s — the index sweep may be too large (missing ignore rules?) or AV is throttling git`;
  }
  const meaningful = (r.stderr || r.stdout)
    .split(/\r?\n/)
    .filter(l => l.trim() && !l.startsWith("warning:") && !(op === "git init" && l.startsWith("hint:")))
    .join("\n")
    .trim() || "(no error output)";
  return `${op} failed: ${meaningful.length > 1500 ? meaningful.slice(0, 1500) + " …[truncated]" : meaningful}`;
}

export async function getHeadSha(cwd: string): Promise<string> {
  const r = await gitRun(["rev-parse", "HEAD"], { cwd });
  if (r.exitCode !== 0) throw new Error(gitFailText("git rev-parse HEAD", r));
  return r.stdout.trim();
}

export interface GitBaseline {
  sha: string;
  /** True when this call ran `git init` (dir wasn't a repo). */
  initialized: boolean;
  /** True when this call created the baseline commit (repo had no HEAD). */
  committed: boolean;
}

export function describeGitBaselineFailure(cwd: string, winCage: boolean, failure: string): string {
  const account = `Windows sandbox account: ${winCage ? "yes (guarded mode)" : "no"}.`;
  let state = ".git state could not be inspected.";
  try {
    const gitDir = join(cwd, ".git");
    const entry = statSync(gitDir, { throwIfNoEntry: false });
    if (!entry) state = ".git is missing.";
    else if (entry.isFile()) state = ".git is a file.";
    else if (entry.isDirectory()) {
      const head = statSync(join(gitDir, "HEAD"), { throwIfNoEntry: false });
      state = `.git is a directory ${head ? "with" : "without"} HEAD.`;
      if (!head && failure.startsWith("git init failed:") && failure.includes("cannot lock ref 'HEAD': unable to create directory")) {
        state += "\ngit created .git but could not write .git/HEAD: this process could not create files in the project folder. Possible causes: folder permissions for the account git ran as, or Windows Controlled Folder Access blocking git.exe.";
      }
    }
  } catch { /* A denied inspection must not replace the original Git failure. */ }
  return `${account}\n${state}`;
}

/**
 * Establish the git baseline the loop's rollback/diff machinery requires.
 * The loop can't assume its precondition into existence — nothing upstream
 * (build_app, finalize_app_build, a hand-made dir) guarantees a repo, and
 * without one every fresh project halts before chunk 1.
 *
 * Three states handled: not a repo → init + commit-all; repo with no HEAD
 * (fresh init) → commit-all; repo with HEAD → no-op. A dir nested inside a
 * larger repo counts as "has HEAD" — same contract as before: chunks commit
 * to whatever repo contains the project.
 */
export async function ensureGitBaseline(cwd: string): Promise<GitBaseline> {
  try {
    return await establishGitBaseline(cwd);
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    throw new Error(`${failure}\n${describeGitBaselineFailure(cwd, gitUsesWindowsSandboxAccount(), failure)}`, { cause: error });
  }
}

async function establishGitBaseline(cwd: string): Promise<GitBaseline> {
  const inside = await gitRun(["rev-parse", "--is-inside-work-tree"], { cwd });
  let initialized = false;
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    const init = await gitRun(["init"], { cwd });
    if (init.exitCode !== 0) throw new Error(gitFailText("git init", init));
    initialized = true;
    writeStarterGitignore(cwd);
  }
  await ensureLoopExcludes(cwd);

  const head = await gitRun(["rev-parse", "HEAD"], { cwd });
  if (head.exitCode === 0) return { sha: head.stdout.trim(), initialized, committed: false };

  const add = await gitRun(["add", "-A"], { cwd, timeoutMs: SWEEP_TIMEOUT_MS });
  if (add.exitCode !== 0) throw new Error(gitFailText("git add -A", add, SWEEP_TIMEOUT_MS));

  // --allow-empty: an empty dir still gets a baseline sha to roll back to.
  const commit = await commitWithIdentity(["commit", "--allow-empty", "-m", "chore: baseline before auto-build"], { cwd });
  if (commit.exitCode !== 0) throw new Error(gitFailText("baseline commit", commit));

  return { sha: await getHeadSha(cwd), initialized, committed: true };
}

// Junk the loop must never sweep into a chunk commit: dependency trees,
// framework build output, and the loop's own runtime state. Slow sweeps of
// node_modules are also what pushed `git add .` past its timeout.
const LOOP_EXCLUDES = [
  "node_modules/",
  ".next/",
  "dist/",
  "build/",
  "out/",
  "coverage/",
  "*.log",
  // What LAX keeps beside an app (app-runtime/app-build-brief.ts, the smoke
  // check's screenshots). Out of commits, but not one of the engine's files
  // below: those stay out of sync too, and the app's description must sync.
  ".lax-build/",
  ...ENGINE_STATE_PATTERNS,
];
const EXCLUDE_MARKER = "# lax-auto-build excludes";

/** A fresh project gets a real .gitignore — correct default for something
 *  the user will eventually push. Never touches an existing file. */
function writeStarterGitignore(cwd: string): void {
  const p = join(cwd, ".gitignore");
  if (existsSync(p)) return;
  try {
    writeFileSync(p, LOOP_EXCLUDES.concat(".env", ".env.local", ".DS_Store").join("\n") + "\n");
  } catch { /* best-effort — the info/exclude block below still protects the loop */ }
}

/**
 * Idempotently add the loop's exclude patterns to `.git/info/exclude` —
 * repo-local, invisible to the working tree, and effective even when the
 * project pre-exists without a .gitignore (the live failure: chunk commits
 * swept node_modules/ + .next/ and `git add .` timed out). Only when the
 * project dir IS the repo toplevel — writing excludes into a PARENT repo's
 * info/exclude would ignore these patterns across someone else's tree.
 */
async function ensureLoopExcludes(cwd: string): Promise<void> {
  try {
    const top = await gitRun(["rev-parse", "--show-toplevel"], { cwd });
    if (top.exitCode !== 0) return;
    const gitDirR = await gitRun(["rev-parse", "--git-dir"], { cwd });
    if (gitDirR.exitCode !== 0) return;
    // Same dir check via git itself (spelling-proof): prefix is empty at toplevel.
    const prefix = await gitRun(["rev-parse", "--show-prefix"], { cwd });
    if (prefix.exitCode !== 0 || prefix.stdout.trim() !== "") return;

    const gitDirRaw = gitDirR.stdout.trim();
    const gitDir = isAbsolute(gitDirRaw) ? gitDirRaw : join(cwd, gitDirRaw);
    const excludePath = join(gitDir, "info", "exclude");
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf-8") : "";
    // A project excluded by an older list gets the patterns added since.
    const have = new Set(existing.split(/\r?\n/));
    const missing = LOOP_EXCLUDES.filter((p) => !have.has(p));
    if (existing.includes(EXCLUDE_MARKER) && missing.length === 0) return;
    const block = existing.includes(EXCLUDE_MARKER) ? missing : [EXCLUDE_MARKER, ...LOOP_EXCLUDES];
    mkdirSync(join(gitDir, "info"), { recursive: true });
    writeFileSync(excludePath, existing + (existing.endsWith("\n") || !existing ? "" : "\n") + block.join("\n") + "\n");
  } catch { /* best-effort — a failed exclude write must not block the build */ }
}

export async function gitDiffPath(cwd: string, sinceSha: string, pathSpec: string, contextLines?: number): Promise<string> {
  // Past its limit the capture drops what arrives: output came and nothing grew.
  let kept = 0;
  let cut = false;
  const onOutput = ({ stdout, stderr }: { stdout: string; stderr: string }) => {
    cut ||= stdout.length + stderr.length === kept;
    kept = stdout.length + stderr.length;
  };
  // No external diff or textconv driver: either is a program the repo config names.
  const r = await gitRun(["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...(contextLines === undefined ? [] : [`--unified=${contextLines}`]), sinceSha, "--", pathSpec], { cwd, onOutput });
  if (r.exitCode !== 0) throw new Error(gitFailText("git diff", r));
  if (cut) throw new Error("git diff gave more output than one run captures, so its end was not seen");
  return r.stdout;
}

/**
 * The files a chunk changed since `sinceSha`: committed, uncommitted and new,
 * without the engine's own files (engine-state-files.ts). Read from git, never
 * from the worker's account of it: a worker's own list was the only source
 * until 2026-11-26, and nothing checked it. Empty when git cannot say.
 */
export async function chunkChangedFiles(cwd: string, sinceSha: string): Promise<string[]> {
  // --no-renames: a file moved (or deleted beside a new one with the same
  // content) is listed under both paths, not folded into the new one.
  const changed = await gitRun(["diff", "--name-only", "--no-renames", "-z", sinceSha], { cwd });
  const fresh = await gitRun(["ls-files", "--others", "--exclude-standard", "-z"], { cwd });
  if (changed.exitCode !== 0 || fresh.exitCode !== 0) return [];
  const engines = (file: string) => file.split("/").some((part, i, all) => isEngineStateEntry(part, i < all.length - 1));
  return [...new Set([...changed.stdout.split("\0"), ...fresh.stdout.split("\0")].filter(Boolean))].filter((f) => !engines(f)).sort();
}

export async function gitStatusPorcelain(cwd: string): Promise<string> {
  const r = await gitRun(["status", "--porcelain"], { cwd, timeoutMs: SWEEP_TIMEOUT_MS });
  if (r.exitCode !== 0) throw new Error(gitFailText("git status", r, SWEEP_TIMEOUT_MS));
  return r.stdout;
}

/** Tracked files git reads as changed from HEAD: those whose content changed,
 *  and those only rewritten (a new size, the same content), which `git status`
 *  reports as modified all the same (worktree-core.ts reRecordUnchangedFiles). */
async function changedTrackedFiles(cwd: string): Promise<string[]> {
  const r = await gitRun(["diff-index", "--name-only", "-z", "HEAD"], { cwd, timeoutMs: SWEEP_TIMEOUT_MS });
  if (r.exitCode !== 0) throw new Error(gitFailText("git diff-index", r, SWEEP_TIMEOUT_MS));
  return r.stdout.split("\0").filter(Boolean);
}

/**
 * Run a check on the base project tree, then put back every tracked file the
 * check rewrote, so the base is as the last merge left it. A verification run
 * on base (the merged re-gate, phase-gate scoring) runs the project's own
 * build, and a build may regenerate tracked files: the structure kit rewrites
 * docs/codebase-map.md on every run. Left there, the base read as having
 * uncommitted changes and the next reviewed chunk's merge was refused
 * (label-check chunk 10, 2026-11-23). A file already changed before the check
 * is left alone: it is not the check's to undo.
 */
export async function leavingTrackedFilesAsFound<T>(cwd: string, run: () => Promise<T>): Promise<{ value: T; restored: string[] }> {
  const before = await changedTrackedFiles(cwd).catch(() => null);
  const value = await run();
  if (!before) return { value, restored: [] };
  const restored = (await changedTrackedFiles(cwd).catch(() => [] as string[])).filter((f) => !before.includes(f));
  if (restored.length === 0) return { value, restored };
  const r = await gitRun(["checkout", "--", ...restored], { cwd, timeoutMs: SWEEP_TIMEOUT_MS });
  if (r.exitCode !== 0) throw new Error(gitFailText("git checkout (restore what the check rewrote)", r, SWEEP_TIMEOUT_MS));
  return { value, restored };
}

export async function gitAdd(cwd: string, pathSpec: string): Promise<void> {
  const r = await gitRun(["add", "--", pathSpec], { cwd, timeoutMs: SWEEP_TIMEOUT_MS });
  if (r.exitCode !== 0) throw new Error(gitFailText(`git add ${pathSpec}`, r, SWEEP_TIMEOUT_MS));
}

/**
 * Commit with `message` as one argv entry, so quotes and newlines reach git
 * as written. Returns the new HEAD sha.
 *
 * Skips the commit entirely if nothing's staged — returns the existing
 * HEAD instead. This way the loop can safely call commit after a chunk
 * that turned out to be doc-only or whose changes were unstaged for
 * some reason; we don't error on "nothing to commit."
 */
export async function gitCommit(cwd: string, message: string): Promise<{ sha: string; committed: boolean }> {
  const status = await gitStatusPorcelain(cwd);
  const hasStaged = status.split(/\r?\n/).some(l => /^[MARCD]/.test(l));
  if (!hasStaged) {
    const sha = await getHeadSha(cwd);
    return { sha, committed: false };
  }
  const r = await commitWithIdentity(["commit", "-m", message], { cwd, timeoutMs: SWEEP_TIMEOUT_MS });
  if (r.exitCode !== 0) throw new Error(gitFailText("git commit", r, SWEEP_TIMEOUT_MS));
  const sha = await getHeadSha(cwd);
  return { sha, committed: true };
}

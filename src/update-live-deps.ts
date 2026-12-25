/**
 * The update paths' shared steps that touch the live install or git: the
 * dependency install on the live tree and the git commands both git-route
 * halves (prepare, land) run. Every one runs off the event loop.
 */
import { clearDepsInstallPending } from "./desktop-contract/deps-install-pending.js";
import { composeGitArgs, execGit } from "./git-safety.js";
import { createLogger } from "./logger.js";
import { runNpmAt } from "./self-edit/sandbox-gates.js";
import { noteLiveDepsBehind } from "./update-deps-record.js";

const logger = createLogger("update-pipeline");
const GIT_TIMEOUT_MS = 60_000;

/** A `git ...` command in `cwd`, off the event loop (the fetch waits on the network). */
export async function updateGit(cmd: string, cwd: string, timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  return (await execGit(composeGitArgs(cmd.replace(/^git\s+/, "")), { cwd, timeout: timeoutMs })).trim();
}

/** How many commits on the fetched origin/main bring a change this checkout lacks —
 *  whether there is an update at all. Counted by change, not by commit id: a
 *  developer_mode install whose own commit reached origin as a copy (cherry-picked
 *  or rebased, so a new id) already has that change, and an id count offered it
 *  as an update that would only merge in what was already there. */
export async function upstreamChangesMissing(cwd: string): Promise<number> {
  const commits = async (side: string) =>
    (await updateGit(`git rev-list --no-merges --cherry-pick ${side} HEAD...origin/main`, cwd)).split(/\s+/).filter(Boolean);
  const upstream = await commits("--right-only");
  if (upstream.length === 0) return 0;
  // git's own match compares the whole diff, so a rebased copy whose
  // regenerated files differ (another base, other map lines) still looks new
  // (2026-11-21: the auth fix on origin, banner on an install that had it).
  // Compare the rest of the change instead, against this checkout's commits
  // that git could not match.
  const local = await commits("--left-only");
  if (local.length === 0) return upstream.length;
  const here = new Set(await Promise.all(local.map((sha) => sourceChange(sha, cwd))));
  let missing = 0;
  for (const sha of upstream) {
    const change = await sourceChange(sha, cwd);
    if (change && !here.has(change)) missing++;
  }
  return missing;
}

/** Paths handed to one `git check-attr`: well under Windows' command-line limit. */
const ATTR_BATCH = 200;

/** `git <args>` in `cwd` off the event loop, argv as given (paths may hold spaces). */
async function gitArgv(args: string[], cwd: string): Promise<string> {
  return execGit(composeGitArgs(args), { cwd, timeout: GIT_TIMEOUT_MS });
}

/**
 * The files commit `sha` changed that a build or a check rewrites, so two
 * copies of one change made on different bases differ there and nowhere
 * else. The repo declares them in .gitattributes, read as the commit itself
 * has it: `generated-by` marks a file generated from the sources (the codebase
 * map, the capabilities doc; the same list scripts/regen-generated-docs.mjs
 * and the worker-merge resolver read), and `ratchet` a shrink-only list a
 * check's `--tighten` rewrites (never generated afresh: re-seeding one would
 * hide a file that grew). A commit that touches only these brings nothing a
 * build here would not make itself.
 */
async function rewrittenFilesIn(sha: string, cwd: string): Promise<string[]> {
  const files = (await gitArgv(["show", "--format=", "--name-only", "-z", sha], cwd)).split("\0").map((f) => f.trim()).filter(Boolean);
  const rewritten = new Set<string>();
  for (let i = 0; i < files.length; i += ATTR_BATCH) {
    const fields = (await gitArgv(["check-attr", "-z", `--source=${sha}`, "generated-by", "ratchet", "--", ...files.slice(i, i + ATTR_BATCH)], cwd)).split("\0");
    for (let f = 0; f + 2 < fields.length; f += 3) {
      const [file, attr, value] = fields.slice(f, f + 3);
      if (attr === "generated-by" ? value !== "unspecified" && value !== "unset" : value === "set") rewritten.add(file);
    }
  }
  return [...rewritten];
}

/** A commit's change outside the files builds rewrite, without the line numbers
 *  and blob ids that differ between copies on different bases: its file
 *  headers and its added and removed lines. Empty when nothing else changed. */
async function sourceChange(sha: string, cwd: string): Promise<string> {
  const excluded = (await rewrittenFilesIn(sha, cwd)).map((f) => `:(exclude,literal)${f}`);
  const diff = await gitArgv(["show", "--format=", "--no-color", "--no-ext-diff", "-p", sha, "--", ".", ...excluded], cwd);
  return diff.split("\n").filter((l) => /^(diff --git |[+-])/.test(l)).join("\n");
}

const LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
/** The file operations npm reports a lock on. The same codes on `connect` are a
 *  firewall, and on `spawn` a blocked program: waiting fixes neither. */
const FILE_SYSCALLS = new Set(["unlink", "rmdir", "rm", "rename", "open", "copyfile", "link", "symlink", "mkdir", "scandir", "lstat", "stat", "write", "utime", "futime", "chmod"]);

/** Values of `npm error <field> <value>` lines, npm's own account of the
 *  failure (`npm ERR!` before npm 10). */
function npmErrorField(lines: string[], field: string): string[] {
  const line = new RegExp(`^npm (?:error|ERR!) ${field} (\\S+)`);
  return lines.flatMap((l) => line.exec(l)?.[1] ?? []);
}

/**
 * A Windows file lock (a loaded native module, AV, or the file indexer), as
 * opposed to a real dependency error. The update can DEFER these to next-launch
 * reconcile; it must NOT revert over them.
 *
 * Judged by the code npm says it failed with, never by a lock code anywhere in
 * the output: a failed install also warns about the folders it could not clean
 * up (`npm warn cleanup ... EPERM`), beside whatever really went wrong. Only
 * Windows refuses to replace a file in use. Elsewhere the same codes mean this
 * user may not write there, which no relaunch changes.
 */
export function isDeferrableFileLock(msg: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return false;
  const lines = msg.split(/\r?\n/).map((l) => l.trim()).filter((l) => !/^npm warn\b/i.test(l));
  const codes = npmErrorField(lines, "code");
  if (codes.length > 0) {
    return codes.every((c) => LOCK_CODES.has(c)) && npmErrorField(lines, "syscall").every((s) => FILE_SYSCALLS.has(s));
  }
  // An npm error without a code is not known to be a lock; text that is not
  // npm's at all is a raw file error.
  if (lines.some((l) => /^npm (?:error|ERR!)/.test(l))) return false;
  return /\b(?:EBUSY|EPERM|EACCES)\b|resource busy or locked/i.test(lines.join("\n"));
}

/**
 * Sync the LIVE install's node_modules to the just-applied lockfile.
 *
 * `npm install` (incremental), NEVER `npm ci`: ci wipes node_modules and so must
 * unlink EVERY native module — including ones the running server holds loaded
 * (sqlite-vec's vec0.dll) — which Windows refuses with EPERM. install touches
 * only what changed.
 *
 * Returns deferred=true when the ONLY failure was a Windows file lock on a
 * loaded native module the update bumped: the lockfile on disk is already
 * current, and the next launch's pre-server reconcile (desktop/src/reconcile.ts)
 * reinstalls deps BEFORE the server child loads any native module, where the
 * in-place swap is safe. Rethrows any other npm error (a real dependency
 * problem). Shared by the git and rolling paths so both defer identically
 * instead of one reverting where the other defers.
 *
 * From before npm starts until an install succeeds the folder is on record as
 * owing one, so a deferral, a failure or a crash half-way is finished by the
 * next launch even when nothing else there says the packages are behind.
 */
export async function syncLiveDeps(installDir: string): Promise<{ deferred: boolean }> {
  noteLiveDepsBehind(installDir, "the install did not finish");
  // Async: a synchronous install held the server for its whole run (19-28 s
  // freezes logged during one update).
  // --no-save: the lockfile stays as committed. A plain install under another
  // npm major rewrites it, and a git install then refuses the next update over
  // a "local change" it made itself (desktop/src/reconcile-deps.ts NPM_INSTALL_ARGS).
  const r = await runNpmAt(installDir, ["install", "--no-save"]);
  if (r.ok) {
    clearDepsInstallPending(installDir);
    return { deferred: false };
  }
  const msg = r.stderr || r.stdout || "npm install failed";
  noteLiveDepsBehind(installDir, msg.split("\n").find((line) => line.trim() && !/^npm warn\b/i.test(line)) ?? "npm install failed");
  if (!isDeferrableFileLock(msg)) throw new Error(msg.slice(-1500));
  logger.warn(`[update] live npm install hit a file lock; deferring deps to next-launch reconcile: ${msg.split("\n")[0]}`);
  return { deferred: true };
}

/**
 * Canonical git-safety layer — the ONE source of truth for the config flags the
 * app injects into every git invocation it makes against a real checkout.
 *
 * `gc.auto=0` disables Git's automatic garbage collection. Auto-gc is
 * default-enabled and fires opportunistically after object-creating commands
 * (fetch / merge / commit / stash); its repack+prune deletes objects it deems
 * unreachable. When any op momentarily severs a reachability root — a boot
 * `git worktree prune`, a `git branch -d`, a stash apply/drop — the very next
 * auto-gc can prune the now-transiently-unreachable objects from a SHARED
 * object store and corrupt the repo ("bad object HEAD"). Injecting the flag
 * per-invocation makes that cascade impossible without persisting any config
 * into the user's checkout.
 *
 * The app spawns git two ways, so this module offers both shapes and NOTHING
 * else should re-derive the flag list:
 *   composeGitArgs — argv arrays (execFileSync / spawn)
 *   gitSafeCmd     — shell command strings (execSync)
 *
 * and {@link gitExecutable}, the program the argv runners spawn, with
 * {@link execGitSync}, the one synchronous runner, and {@link execGit}, the one
 * asynchronous runner (for anything a server request or background job waits
 * on: a synchronous git fetch holds the whole server until the network answers).
 */

import { execFile, execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { statSync } from "node:fs";
import { devNull } from "node:os";
import { resolve } from "node:path";

import { gitElsewhere } from "./agency/git-elsewhere.js";
import { isToolchainEnv, pickChildEnv } from "./desktop-contract/child-env-policy.js";
import { killOrphansOfSync } from "./process-tree-kill.js";

/** Config flags prepended to EVERY git invocation the app makes. With auto-gc
 *  off, the `git maintenance run --auto` that commit, merge and fetch still
 *  start in the background has nothing to do, and on Windows each start costs
 *  ~60 ms: three per worker merge (2026-12-12). `maintenance.auto=false` stops
 *  the start; a git too old to know the key ignores it.
 *
 *  No repository hook and no fsmonitor program runs either. The app's own git
 *  is plumbing in checkouts whose files an agent wrote (a worker's worktree, a
 *  self_edit, a downloaded update), and a hook folder named by such a repo's
 *  config runs on the host outside every gate the agent's commands pass. A
 *  user's or a worker's own git runs their hooks as before.
 *
 *  Paths come back as they are named. By default git escapes every letter
 *  outside ASCII in a listed path, and a caller that opened the escaped name
 *  found no file: a worker's `Übersicht.md` was counted and never delivered.
 *  Only a quote, a backslash or a control character is still escaped, so a
 *  gate that decides on names reads them with `-z` (agency/changed-files.ts). */
export const GIT_SAFETY_ARGS: readonly string[] = [
  "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`,
  "-c", "core.quotePath=false",
];

// Beyond a build tool's environment: how git reaches a remote and asks for a
// login (ssh-agent, a credential helper on the desktop's keyring), and signing.
const GIT_REACH_ENV: ReadonlySet<string> = new Set([
  "SSH_AUTH_SOCK", "SSH_AGENT_PID", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "GNUPGHOME", "GPG_TTY", "EMAIL",
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS",
]);
// Config handed over in the environment can hold a login (http.extraHeader).
const GIT_ENV_CONFIG = /^GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_|VALUE_)/;

/**
 * The environment of every git the app runs: what git needs to work and to
 * reach a remote, its own GIT_* settings, and none of the credentials the
 * server holds. Git runs programs a repository names (filters, diff drivers),
 * and hands them its environment.
 */
export function gitChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return pickChildEnv(base, (name) =>
    isToolchainEnv(name) || GIT_REACH_ENV.has(name) || (name.startsWith("GIT_") && !GIT_ENV_CONFIG.test(name)));
}

/** The config the server's environment hands git, which {@link gitChildEnv} leaves out:
 *  for the publish review alone, whose git has to answer as the agent's own push would. */
export function gitEnvConfig(): NodeJS.ProcessEnv {
  // Not pickChildEnv: it takes GIT_CONFIG_KEY_0 for a credential, and git stops at a rule without its key.
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => GIT_ENV_CONFIG.test(name)));
}

// Ways to the user's sign-in that gitChildEnv keeps and a git with none goes without.
const GIT_SIGN_IN_ENV: ReadonlySet<string> = new Set(["GIT_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ALLOW_PROTOCOL"]);
// An http or credential setting handed over in GIT_CONFIG_PARAMETERS, with its value.
const LOGIN_PARAMETER = /'((?:http|credential)\.[^'=]*)(?:'='|=)[^']*(?:'\\''[^']*)*'/gi;

/**
 * The environment of a git that reads the agent's repository for the publish
 * review: {@link gitChildEnv} without the askpass programs and agent sockets,
 * and with no transport allowed, so git connects nowhere and fetches no missing
 * object (a fetch goes to a remote the repository names, and can start a program
 * it names). The config the server's environment hands git stays, its login
 * settings emptied: still seen, never readable.
 *
 * What this git can still reach is what any program of the user's can: it runs
 * as the user, with their home folder and their files in it.
 */
export function signedOutGitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries({ ...gitChildEnv(), ...gitEnvConfig() })
    .filter(([name]) => !GIT_REACH_ENV.has(name) && !GIT_SIGN_IN_ENV.has(name)));
  for (const [name, value] of Object.entries(env)) {
    const key = /^GIT_CONFIG_KEY_(\d+)$/.exec(name);
    if (key && /^(?:http|credential)\./i.test(value ?? "")) env[`GIT_CONFIG_VALUE_${key[1]}`] = "";
  }
  if (env.GIT_CONFIG_PARAMETERS) env.GIT_CONFIG_PARAMETERS = env.GIT_CONFIG_PARAMETERS.replace(LOGIN_PARAMETER, "'$1'=''");
  return { ...env, GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1" };
}

/**
 * The identity the harness commits under when git has none for the repo: its
 * own commits (a build's chunk, a worktree's work saved before teardown) are
 * tooling plumbing, not authorship. A project the agent made has no local
 * identity, the Windows cage's account never sees a global one, and a user
 * may have set none at all. Prepended to the commit's argv only on that
 * failure ({@link isNoGitIdentity}), so a configured identity always wins.
 */
export const HARNESS_COMMIT_IDENTITY: readonly string[] = ["-c", "user.name=lax-auto-build", "-c", "user.email=auto-build@localagentx.local"];

/** Whether a failed commit's output says git does not know who is committing. */
export function isNoGitIdentity(output: string): boolean {
  return /user\.(name|email)|tell me who you are/i.test(output);
}

/** Compose the full argv passed to git: safety flags first, then the command. */
export function composeGitArgs(args: string[] | string): string[] {
  const argv = Array.isArray(args) ? args : args.split(/\s+/).filter(Boolean);
  return [...GIT_SAFETY_ARGS, ...argv];
}

/**
 * Prepend the safety flags to a `git ...` shell command so its fetch / merge /
 * commit / stash can never trigger auto-gc. Non-git commands (npm, etc.) pass
 * through unchanged.
 */
export function gitSafeCmd(cmd: string): string {
  return /^git\s/.test(cmd) ? cmd.replace(/^git\s/, `git ${GIT_SAFETY_ARGS.join(" ")} `) : cmd;
}

/**
 * The git a Git for Windows install runs for `git`, from the exec path that git
 * reports: `--exec-path` is <prefix>/libexec/git-core and the real git is
 * <prefix>/bin/git.exe, for a standard install and PortableGit alike, whatever
 * the prefix (mingw64, clangarm64). Null when that file is not there: a git
 * that is not Git for Windows' has no launcher in front of it.
 */
export function realGitBeside(execPath: string): string | null {
  const candidate = resolve(execPath, "..", "..", "bin", "git.exe");
  return statSync(candidate, { throwIfNoEntry: false })?.isFile() ? candidate : null;
}

let resolvedGit: string | undefined;

/**
 * The program the argv runners spawn: on Windows the git that does the work,
 * not Git for Windows' launcher.
 *
 * `git` on a Windows PATH is the launcher (<Git>\cmd\git.exe or
 * <Git>\bin\git.exe), which runs the real git as its own child. A runner that
 * kills its child (execFileSync on timeout or past maxBuffer) ended only the
 * launcher, and the real git ran on in the repo, holding the folder open.
 * Spawned directly, the child the runner kills is the git that is working.
 * Elsewhere, or when no real git is found, the name stays `git`.
 */
export function gitExecutable(): string {
  if (process.platform !== "win32") return "git";
  if (resolvedGit) return resolvedGit;
  let execPath: string;
  try {
    execPath = execFileSync("git", ["--exec-path"], { encoding: "utf-8", timeout: 10_000, windowsHide: true }).trim();
  } catch {
    return "git"; // not cached: a git installed later is found on the next call
  }
  resolvedGit = realGitBeside(execPath) ?? "git";
  return resolvedGit;
}

/** Every runner's first step: git is not started in a repository whose own files
 *  point it at another computer, as far as gitElsewhere reads them. The caller hears it as git failing. */
export function refuseGitElsewhere(args: readonly string[], cwd: string): void {
  const place = gitElsewhere(cwd, args);
  if (place !== null) throw new Error(`git was not run in ${cwd}: its repository points to ${place}, which is not on this computer`);
}

/**
 * What a runner of its own spawns (one that hashes or streams the output, or runs git
 * in the cage), for {@link gitExecutable} or the git it finds itself: the composed
 * argv and the reduced environment, once {@link refuseGitElsewhere} has passed.
 */
export function gitLaunch(args: string[], cwd: string): { args: string[]; env: NodeJS.ProcessEnv } {
  refuseGitElsewhere(args, cwd);
  return { args: composeGitArgs(args), env: gitChildEnv() };
}

/**
 * The one synchronous git runner: execFileSync on {@link gitExecutable}, and
 * when the call's timeout or maxBuffer cuts it off, nothing git started is
 * left running. On Windows a hook's programs outlive the git that ran them
 * ({@link killOrphansOfSync}). The args are passed as given: compose them first.
 * Runs on {@link gitChildEnv} unless the caller brings an environment.
 */
export function execGitSync(args: string[], options: ExecFileSyncOptionsWithStringEncoding): string {
  refuseGitElsewhere(args, String(options.cwd ?? process.cwd()));
  const startedAt = Date.now();
  try {
    return execFileSync(gitExecutable(), args, { ...options, env: options.env ?? gitChildEnv() });
  } catch (e) {
    const err = e as { code?: string; pid?: number };
    if (err.pid && (err.code === "ETIMEDOUT" || err.code === "ENOBUFS")) killOrphansOfSync(err.pid, startedAt, Date.now());
    throw e;
  }
}

/**
 * {@link execGitSync} without holding the event loop: git runs while the server
 * keeps answering. Takes the full argv (pass it through {@link composeGitArgs});
 * resolves with stdout, rejects with git's stderr attached on a non-zero exit.
 * `env` is laid over {@link gitChildEnv}.
 */
export function execGit(args: string[], options: { cwd: string; timeout?: number; maxBuffer?: number; env?: Record<string, string> }): Promise<string> {
  const startedAt = Date.now();
  return new Promise((resolveRun, rejectRun) => {
    refuseGitElsewhere(args, options.cwd);
    const child = execFile(gitExecutable(), args, {
      cwd: options.cwd, encoding: "utf-8", windowsHide: true, env: { ...gitChildEnv(), ...options.env },
      timeout: options.timeout ?? 60_000, maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (!err) { resolveRun(stdout); return; }
      if ((err as { killed?: boolean }).killed && child.pid) killOrphansOfSync(child.pid, startedAt, Date.now());
      rejectRun(Object.assign(err, { stdout, stderr }));
    });
  });
}

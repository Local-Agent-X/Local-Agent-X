/**
 * The one way the app runs git with the user's sign-in on behalf of a
 * repository the agent can write.
 *
 * The rule: git that holds the user's sign-in never opens such a repository.
 * Git takes where it connects, which programs it starts and which objects it
 * fetches from the repository it is in, so a signed-in git there does what the
 * repository says with the user's login. So {@link signedInGit} takes no folder:
 * it runs in one the app makes for that one command, in the data folder (which
 * the agent's caged shell cannot write, and its file tools only with the user's
 * yes), with no repository in it and none looked for around it, on settings the
 * app passes. The caller has read the repository with a git that has no sign-in
 * (signedOutGitEnv, git-safety.ts), and passes what it found, the address
 * included, as plain arguments.
 *
 * The settings, a login in an http header among them, go to that one process in
 * its environment and are never written down.
 *
 * On a machine with no usable shell cage the agent's shell runs as the user, so
 * it can write this folder as it can the user's own git config. What holds there
 * is that no setting in the repository reaches the signed-in git.
 */
import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { isPidAlive } from "./desktop-contract/pid-probe.js";
import { settingsEnv, type GitSetting } from "./git-env-config.js";
import { composeGitArgs, execGit, gitChildEnv } from "./git-safety.js";
import { getLaxDir } from "./lax-data-dir.js";

/** The app's folder is not one it may use; the message says why. */
export class AppGitFolderError extends Error {}

// A run takes seconds. One whose app is gone may have left a git that is still
// ending; one whose app seems alive past an hour had its number taken over.
const ENDED_AFTER_MS = 2 * 60_000;
const NEVER_THIS_LONG_MS = 60 * 60_000;

// Windows holds a folder a moment after the last program in it ends.
const remove = (folder: string): Promise<void> => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);

const parentFolder = (): string => join(getLaxDir(), "git-sign-in");

/** Removes what runs that were ended midway left. Called at start and before each run. */
export async function sweepGitFolders(now = Date.now()): Promise<void> {
  const parent = parentFolder();
  const held = await lstat(parent).catch(() => null);
  if (!held) return;
  // A junction reads as a link here too. What it leads to is not the app's.
  if (!held.isDirectory()) throw new AppGitFolderError(`${parent} is a link to another place, or not a folder; remove it and try again`);
  await Promise.all((await readdir(parent)).map(async (name) => {
    const folder = join(parent, name), made = (await lstat(folder).catch(() => null))?.mtimeMs;
    if (made === undefined) return;
    const owner = Number(/^run-(\d+)-/.exec(name)?.[1] ?? process.pid);
    if (now - made > (isPidAlive(owner) ? NEVER_THIS_LONG_MS : ENDED_AFTER_MS)) await remove(folder);
  }));
}

/** Runs `use` with an empty folder of the app's own, removed afterwards. */
export async function inAppGitFolder<T>(use: (folder: string) => Promise<T>): Promise<T> {
  await sweepGitFolders();
  const parent = parentFolder();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  // Made for the owner alone (mkdtemp's 0700; on Windows, the data folder's own access list).
  const folder = await mkdtemp(join(parent, `run-${process.pid}-`));
  try { return await use(folder); } finally { await remove(folder); }
}

// Over any setting: no prompt or window that would hold the caller up, and only
// transports that go to another machine.
const SIGNED_IN_ARGS = ["-c", "core.askPass=", "-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never"];
const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * Run git signed in as `settings` sign in (the user's own, which their
 * credential helpers and ssh command are among) and the user's ssh agent.
 * Resolves with stdout; rejects as {@link execGit} does.
 */
export function signedInGit(args: string[], options: { settings: readonly GitSetting[]; timeoutMs: number; env?: Record<string, string> }): Promise<string> {
  return inAppGitFolder((folder) => execGit(composeGitArgs([...SIGNED_IN_ARGS, ...args]), {
    cwd: folder, timeout: options.timeoutMs, maxBuffer: MAX_OUTPUT, base: gitChildEnv(process.env, "signed-in"),
    env: {
      ...options.env, ...settingsEnv(options.settings),
      // The settings are all git reads: no config file, and, its folder named,
      // no repository in the folders above.
      GIT_CONFIG_GLOBAL: join(folder, "none"), GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: folder,
      GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C",
    },
  }));
}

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
 * yes), with no repository in it and none looked for around it, on a config the app writes.
 * The caller has read the repository with a git that has no sign-in
 * (signedOutGitEnv, git-safety.ts), and passes what it found, the address
 * included, as plain arguments.
 *
 * On a machine with no usable shell cage the agent's shell runs as the user, so
 * it can write this folder as it can the user's own git config. What holds there
 * is that no setting in the repository reaches the signed-in git.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { composeGitArgs, execGit } from "./git-safety.js";
import { getLaxDir } from "./lax-data-dir.js";

/** One git setting; a null value is a key written with no `=`, which git reads as true. */
export interface GitSetting { key: string; value: string | null }

/** Runs `use` with an empty folder of the app's own, removed afterwards. */
export async function inAppGitFolder<T>(use: (folder: string) => Promise<T>): Promise<T> {
  const parent = join(getLaxDir(), "git-sign-in");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const folder = await mkdtemp(join(parent, "run-"));
  try { return await use(folder); } finally {
    // Windows holds a folder a moment after the last program in it ends.
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}

const quoted = (text: string): string => `"${text.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;

function settingLines({ key, value }: GitSetting): string {
  const first = key.indexOf("."), last = key.lastIndexOf(".");
  // A section's own name escapes only the quote and the backslash.
  const inner = first === last ? "" : ` "${key.slice(first + 1, last).replace(/["\\]/g, "\\$&")}"`;
  return `[${key.slice(0, first)}${inner}]\n\t${key.slice(last + 1)}${value === null ? "" : ` = ${quoted(value)}`}\n`;
}

/** Writes `settings` as a config file in `folder`, and returns the environment
 *  that makes it all git reads of the user's and the system's config. */
export async function onlyTheseSettings(folder: string, settings: readonly GitSetting[]): Promise<Record<string, string>> {
  const file = join(folder, "settings");
  await writeFile(file, settings.map(settingLines).join(""), { encoding: "utf-8", mode: 0o600 });
  return { GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: "1" };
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
  return inAppGitFolder(async (folder) => {
    const cwd = join(folder, "empty");
    await mkdir(cwd);
    return execGit(composeGitArgs([...SIGNED_IN_ARGS, ...args]), {
      cwd, timeout: options.timeoutMs, maxBuffer: MAX_OUTPUT,
      env: {
        ...options.env, ...await onlyTheseSettings(folder, options.settings),
        // Named, git looks for no repository in the folders above.
        GIT_DIR: cwd,
        GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C",
      },
    });
  });
}

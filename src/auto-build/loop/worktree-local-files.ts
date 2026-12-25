/**
 * The project's local files a chunk's worktree does not get from git.
 *
 * A worktree holds what git tracks. A project also keeps files git ignores on
 * purpose and its build still needs: a Firebase config, an env file, a
 * stand-in google-services.json. A chunk built in the project itself found
 * them; the same chunk in a worktree did not, and failed its build for a
 * reason that had nothing to do with its code (label-check, 2026-11-22, the
 * Android chunk and the web config).
 *
 * So each ignored FILE is copied into the worktree where the project has it.
 * Ignored FOLDERS are not copied: most are what a build produces or installs
 * (node_modules, dist, a cache), and some are inputs too large to copy into
 * every worktree. The copies are ignored in the worktree too, so no merge ever
 * carries one back.
 *
 * An ignored folder can be an input the owner staged on purpose: PC Lights
 * kept NVIDIA's 130 MB SDK in `.pc-lights-runtime/nvapi` (2026-12-06). Its
 * chunk worker, told never to leave its worktree, could not find it, spent 16
 * minutes rebuilding the headers from GitHub and stopped uncompiled; the retry
 * compiled at once against the project's copy. So a worker in a worktree is
 * told which ignored folders only the project has, to read where they are
 * (projectOnlyFoldersNote). Linking them in instead would let the worktree
 * write into the owner's project.
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git } from "../../agency/worktree-core.js";
import { isEngineStateEntry } from "../engine-state-files.js";

/** Larger than any config: a file past this is build output or data. */
const MAX_LOCAL_FILE_BYTES = 1024 * 1024;
const MAX_LOCAL_FILES = 200;
const MAX_LISTED_FOLDERS = 20;

/** What `projectDir` ignores, by repo-relative path: a folder ignored whole is
 *  one entry ending in "/". The build engine's own state beside the project is
 *  left out: the base's, never a worktree's. */
function ignoredEntries(projectDir: string): string[] {
  return git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"], projectDir)
    .split("\n").map((line) => line.trim()).filter((entry) => {
      if (!entry) return false;
      const parts = entry.replace(/\/$/, "").split("/");
      const leaf = parts.pop()!;
      return !parts.some((part) => isEngineStateEntry(part, true)) && !isEngineStateEntry(leaf, entry.endsWith("/"));
    });
}

function ignoredFiles(projectDir: string): string[] {
  return ignoredEntries(projectDir).filter((entry) => !entry.endsWith("/"));
}

/** Never offered to a worktree: installed dependencies, which it makes for
 *  itself, and LAX's own records beside the app, which no build reads. */
const NOT_OFFERED = new Set(["node_modules", ".lax-build"]);

const samePath = (a: string, b: string): boolean => {
  const norm = (p: string) => resolve(p).replace(/\\/g, "/").replace(/\/$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

/** The project a git worktree was cut from, and the folders git ignores there
 *  that the worktree does not have. Null for a folder that is not a linked
 *  worktree (the project itself, a plain folder). */
export function projectOnlyFolders(worktreePath: string): { projectDir: string; folders: string[] } | null {
  let projectDir: string;
  try {
    const top = git(["rev-parse", "--show-toplevel"], worktreePath);
    projectDir = dirname(git(["rev-parse", "--path-format=absolute", "--git-common-dir"], worktreePath));
    if (samePath(projectDir, top)) return null;
  } catch {
    return null; // not a git folder: nothing was left behind by a worktree
  }
  let folders: string[];
  try {
    folders = ignoredEntries(projectDir).filter((entry) =>
      entry.endsWith("/") && !NOT_OFFERED.has(entry.slice(0, -1).split("/").pop()!) && !existsSync(join(worktreePath, entry)));
  } catch {
    return null; // the project's ignores could not be read: say nothing rather than guess
  }
  return { projectDir: projectDir.replace(/\\/g, "/"), folders: folders.slice(0, MAX_LISTED_FOLDERS) };
}

/** The paragraph a worker in a worktree is given about the project's ignored
 *  folders it lacks; empty when there are none or it is not in a worktree. */
export function projectOnlyFoldersNote(worktreePath: string): string {
  const found = projectOnlyFolders(worktreePath);
  if (!found || found.folders.length === 0) return "";
  const first = found.folders[0];
  return (
    `This folder is a git worktree of the project at \`${found.projectDir}\`. Git does not carry what the ` +
    `project ignores, so these folders are there and not here: ${found.folders.map((f) => `\`${f}\``).join(", ")}. ` +
    `They are the one exception to staying inside your root: when the chunk needs one as an input (an SDK, ` +
    `staged files, a vendor drop), read it or build against it where it is (\`${found.projectDir}/${first}\`, and ` +
    `so on). Never write, delete or build into it: everything this chunk makes stays in this worktree.\n\n`
  );
}

/**
 * Copy the project's ignored files into a fresh worktree of it. Returns the
 * paths copied; a file the worktree already has, or one too large to be
 * config, is left alone. Never throws: a worktree without them is what every
 * chunk had before, and the chunk's own build says what it could not find.
 */
export function copyLocalFiles(projectDir: string, worktreePath: string): string[] {
  const copied: string[] = [];
  try {
    for (const file of ignoredFiles(projectDir).slice(0, MAX_LOCAL_FILES)) {
      const from = join(projectDir, file);
      const to = join(worktreePath, file);
      if (existsSync(to) || statSync(from).size > MAX_LOCAL_FILE_BYTES) continue;
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      copied.push(file);
    }
  } catch {
    // What was copied so far stands; the rest is missing, as it was before this existed.
  }
  return copied;
}

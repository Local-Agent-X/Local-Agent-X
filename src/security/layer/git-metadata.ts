/**
 * Whether writing a file would change what git takes for a repository, or where a
 * repository points: its config, the git dir and common dir it names, the object
 * stores it borrows from, its HEAD. Git follows each to wherever it says and runs what
 * the config names, so the file tools get the answer for all of them that `.git/config`
 * gets (file-access.ts). Repositories are made and changed with git itself
 * (`git init`, `git config`, `git remote`), which writes these files on its own.
 *
 * Where git would read one: in a `.git` folder, as a `.git` file, and in a folder shaped
 * like a git dir, which is what a `.git` file points to and what a bare repository is. A
 * write that gives a folder that shape counts, whichever of its parts comes last.
 */
import { existsSync, statSync } from "node:fs";
import { join, sep } from "node:path";

const NAMES = new Set(["head", "config", "config.worktree", "commondir", "gitdir"]);

/** Whether git reads `within` (folder names and a file name, below a git dir) for what
 *  the repository is or where it points; its worktrees' and modules' git dirs included. */
const isPointer = (within: string[]): boolean => {
  const name = within[within.length - 1];
  return (within.length === 1 && NAMES.has(name)) || within.slice(-3).join("/") === "objects/info/alternates"
    || (NAMES.has(name) && /^(?:worktrees|modules)$/.test(within[0]));
};

/** The parts of a git dir's shape, by the name each has in the folder. */
const SHAPE = new Set(["head", "commondir", "objects", "refs"]);

/** Whether a folder has a git dir's shape, once it also holds `added`. */
function gitDirShaped(folder: string, added?: string): boolean {
  const has = (name: string): boolean => added === name.toLowerCase() || existsSync(join(folder, name));
  return has("HEAD") && (has("commondir") || (has("objects") && has("refs")));
}

/** `path`: a full path on this computer. */
export function writesGitMetadata(path: string): boolean {
  const parts = path.split(sep), names = parts.map((part) => part.toLowerCase()), last = parts.length - 1;
  const dotGit = names.lastIndexOf(".git");
  if (dotGit === last) return !statSync(path, { throwIfNoEntry: false })?.isDirectory();
  if (dotGit >= 0 && isPointer(names.slice(dotGit + 1))) return true;
  for (let at = last; at > 0; at--) {
    if (!SHAPE.has(names[at]) && !isPointer(names.slice(at))) continue;
    const folder = parts.slice(0, at).join(sep) + sep;
    if (gitDirShaped(folder)) { if (isPointer(names.slice(at))) return true; } else if (gitDirShaped(folder, names[at])) return true;
  }
  return false;
}

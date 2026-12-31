/**
 * The files of a repository that send git to another place, as the file tools meet
 * them. Two rules, each exact:
 *   - in a `.git` folder, the files whose whole content is such a place (`commondir`,
 *     `gitdir`, the alternates list), and those and the config of its worktrees' and
 *     submodules' git dirs, are not written by hand: git writes them itself
 *     (`git worktree`, `git submodule`, `git clone`). `.git/config` has its own
 *     refusal (file-access.ts);
 *   - a `.git` FILE is ordinary, so its content is judged: one that names a folder on
 *     another computer is not written (gitPointerRejection, asked by
 *     the tools that know the new text).
 */
import { basename, dirname, resolve } from "node:path";
import { gitDirNamed } from "../../agency/git-elsewhere.js";
import { onOtherComputerThan } from "./local-path.js";
import { onDiskPath, win32OpenedName } from "./on-disk-name.js";

const PLACES = /^(?:(?:commondir|gitdir)|(?:.+\/)?objects\/info\/alternates|(?:worktrees|modules)\/.+\/(?:commondir|gitdir|config|config\.worktree))$/;

/** Every name `path` can be opened by, with forward slashes and in lower case. */
const namesOf = (path: string): string[] =>
  [path, onDiskPath(path), ...(process.platform === "win32" ? [win32OpenedName(path)] : [])].map((name) => name.replace(/\\/g, "/").toLowerCase());

/** Whether `path`, a full path on this computer, is a file in a `.git` folder that
 *  names another place. */
export function namesGitPlace(path: string): boolean {
  return namesOf(path).some((name) => {
    const at = name.lastIndexOf("/.git/");
    return at >= 0 && PLACES.test(name.slice(at + "/.git/".length));
  });
}

export function gitPlaceRefusal(path: string): string {
  const name = basename(path);
  return /^config/i.test(name)
    ? `Blocked: ${name} in a .git folder holds a repository's git settings, so it is not edited by hand here. Change a setting with git config.`
    : `Blocked: ${name} in a .git folder tells git where the repository's other parts are, so it is not edited by hand here.`;
}

/** Why `content` is not to be written to `path`, when that is a `.git` file that would
 *  name a folder on another computer, or null. */
export function gitPointerRejection(path: string, content: string): string | null {
  if (!namesOf(path).some((name) => name.endsWith("/.git"))) return null;
  const named = gitDirNamed(content);
  if (named === null || !onOtherComputerThan([path], resolve(dirname(path), named))) return null;
  return `Not written: a .git file can't send git to a folder on another computer, and ${named} is on one.`;
}

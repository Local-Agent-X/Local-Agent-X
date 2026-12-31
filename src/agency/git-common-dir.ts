import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { onOtherComputerThan } from "../security/layer/local-path.js";

/**
 * The common git dir of the checkout rooted at `cwd`, read from the files git
 * reads to answer `rev-parse --git-common-dir`: `.git` is that dir in a main
 * checkout; in a linked worktree it is a file naming the worktree's own git
 * dir, whose `commondir` names the common one (a submodule's has none: its
 * git dir is the common dir). Every ownership check runs through here, several
 * per merge, and starting git costs ~60 ms on Windows to read two small files
 * (2026-12-12: six per worker merge). Null, and git is asked, for anything
 * else: a bare repo, GIT_DIR or GIT_COMMON_DIR set, a path below the root.
 */
export function commonGitDirFromFiles(cwd: string): string | null {
  return process.env.GIT_DIR || process.env.GIT_COMMON_DIR ? null : readCommonGitDir(cwd);
}

/** The same read whatever the environment says, for a caller asking about the
 *  checkout itself rather than what git run there would use. Null when `cwd`
 *  has no `.git`, or one that is unreadable, names no git dir, or names one on
 *  another computer: that one is not looked for. */
export function readCommonGitDir(cwd: string): string | null {
  const dotGit = join(cwd, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return resolve(dotGit);
    const named = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf-8"));
    if (!named) return null;
    const gitDir = resolve(cwd, named[1].trim());
    if (onOtherComputerThan([cwd], gitDir)) return null;
    const file = join(gitDir, "commondir");
    const common = existsSync(file) ? resolve(gitDir, readFileSync(file, "utf-8").trim()) : gitDir;
    return onOtherComputerThan([cwd], common) ? null : common;
  } catch {
    return null; // no .git here, or unreadable: the caller decides
  }
}

/** How far a file that names another of its kind is followed; git stops at 5 to 10. */
const MAX_NAMED_DEPTH = 10;

const linesOf = (file: string): string[] => {
  try { return readFileSync(file, "utf-8").split(/\r?\n/); } catch { return []; }
};

/** The first of `named` (as written, relative to `base`) that is on another computer
 *  than `home`, or what `inside` finds in one that is not. */
function firstElsewhere(named: string[], base: string, home: string, inside: (path: string) => string | null = () => null): string | null {
  for (const text of named) {
    const path = resolve(base, text);
    const found = onOtherComputerThan([home], path) ? text : inside(path);
    if (found !== null) return found;
  }
  return null;
}

/** The object stores a store borrows from (info/alternates), and theirs. */
function alternateElsewhere(objects: string, home: string, depth = 0): string | null {
  const named = linesOf(join(objects, "info", "alternates")).filter((line) => line !== "" && !line.startsWith("#")).map((line) => line.replace(/^"|"$/g, ""));
  return firstElsewhere(named, objects, home, (path) => (depth < MAX_NAMED_DEPTH ? alternateElsewhere(path, home, depth + 1) : null));
}

const CONFIG_SETTING = /^\s*(?:\[[^\]]*\]\s*)?([\w-]+)\s*=\s*(.*)$/;
/** Settings that name where to fetch from and push to: only a fetch or a push goes there. */
const REMOTE_SETTING = /^(?:push)?url$|^(?:push)?remote$|insteadof$/i;

/** What a config file's settings name, and those of the files it includes. */
function configElsewhere(file: string, home: string, depth = 0): string | null {
  const text = linesOf(file).join("\n").replace(/\\\n/g, "");
  const settings = text.split("\n").flatMap((line) => {
    const m = CONFIG_SETTING.exec(line);
    return m && !REMOTE_SETTING.test(m[1]) ? [{ key: m[1].toLowerCase(), value: m[2].replace(/"/g, "").replace(/\\\\/g, "\\").trim() }] : [];
  });
  const pathsFirst = firstElsewhere(settings.map((s) => s.value), dirname(file), home);
  if (pathsFirst !== null || depth >= MAX_NAMED_DEPTH) return pathsFirst;
  return firstElsewhere(settings.filter((s) => s.key === "path").map((s) => s.value), dirname(file), home, (path) => configElsewhere(path, home, depth + 1));
}

/**
 * What git run in `start` would be pointed at on another computer, as the
 * repository's own files write it, or null: its git dir and common dir, the object
 * stores it borrows from, its config and what that includes, its submodules, and
 * for a `git worktree` command the folders of its worktrees. Git follows each of
 * them, and on Windows a look at one contacts that computer, so the runners
 * (git-safety.ts) do not start git in such a repository. The computer the checkout
 * is on is the owner's own. Read from the files; asks the disk about none of them.
 */
export function gitPlaceElsewhere(start: string, listsWorktrees = false, depth = 0): string | null {
  let root = resolve(start);
  while (!existsSync(join(root, ".git"))) {
    if (dirname(root) === root) return null;
    root = dirname(root);
  }
  const common = readCommonGitDir(root);
  const pointer = linesOf(join(root, ".git")).map((line) => /^gitdir:\s*(.+)$/.exec(line)?.[1].trim()).find((named) => named !== undefined);
  const gitDir = pointer === undefined ? join(root, ".git") : resolve(root, pointer);
  if (pointer !== undefined && onOtherComputerThan([root], gitDir)) return pointer;
  if (common === null) return firstElsewhere([linesOf(join(gitDir, "commondir")).join("\n").trim()], gitDir, root);
  const worktrees = listsWorktrees ? namesIn(join(common, "worktrees")).map((id) => linesOf(join(common, "worktrees", id, "gitdir"))[0] ?? "") : [];
  const submodules = depth < MAX_NAMED_DEPTH
    ? linesOf(join(root, ".gitmodules")).flatMap((line) => /^\s*path\s*=\s*(.+)$/.exec(line)?.[1].replace(/"/g, "").trim() ?? []) : [];
  return alternateElsewhere(join(common, "objects"), root)
    ?? configElsewhere(join(common, "config"), root)
    ?? configElsewhere(join(gitDir, "config.worktree"), root)
    ?? firstElsewhere(worktrees, common, root)
    ?? firstElsewhere(submodules, root, root, (path) => (path !== root && existsSync(join(path, ".git")) ? gitPlaceElsewhere(path, false, depth + 1) : null));
}

function namesIn(folder: string): string[] {
  try { return readdirSync(folder); } catch { return []; }
}

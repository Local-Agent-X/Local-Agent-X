/**
 * Whether git run in a folder would be pointed at another computer by the
 * repository's own files. Git follows what they name, and on Windows a look at such a
 * place contacts that computer, so no runner starts git there (refuseGitElsewhere,
 * git-safety.ts). Read from the files, never from the places they name.
 *
 * What is read, for every repository git would take on its way up from the folder:
 * the `.git` pointer, `commondir`, the object stores it borrows from, its config and
 * what that includes; its submodules; the worktrees a `git worktree` command visits;
 * and, for a command that reads the working tree, each repository inside it. The computer the checkout is on is the owner's own.
 *
 * A config line or an object store this file cannot read with certainty is not
 * guessed at: git is not run there either. The plain subset it reads is all git
 * itself writes: one section or one setting a line, no value carried over to the next.
 *
 * Not seen: a repository nested deeper than the first SCANNED_FOLDERS folders, or in
 * `node_modules`; one the index records and .gitmodules does not, for a command
 * outside READS_WORK_TREE; a fetch from a promisor remote, which goes where the
 * remote's url says, as any fetch does; a link on this computer that leads to a
 * share; the user's own config; and a place named inside a command that a setting has
 * git run.
 */
import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { onOtherComputerThan } from "../security/layer/local-path.js";
import { gitCommand } from "../security/layer/shell-git-argv.js";

/** How far a file that names another of its kind is followed; git stops at 5 to 10. */
const MAX_NAMED_DEPTH = 10;
/** Folders looked through for nested repositories, nearest first: ~30 ms on Windows. */
const SCANNED_FOLDERS = 400;
const READS_WORK_TREE = new Set(["status", "add", "commit", "stash", "clean", "ls-files", "diff", "checkout"]);

const farAway = (named: string): string => `its repository points to ${named}, which is not on this computer`;
const unread = (file: string, line: string): string => `a line of ${file} cannot be read with certainty: ${line.trim().slice(0, 120)}`;

/** What a file that git may read holds: "" when there is none, or this account cannot
 *  open it, as git then cannot. Anything else (a file held open) stops the run. */
function textOf(file: string): string {
  try { return readFileSync(file, "utf-8"); } catch (e) {
    if (/^(?:ENOENT|ENOTDIR|EISDIR|EACCES|EPERM|EINVAL)$/.test((e as NodeJS.ErrnoException).code ?? "")) return "";
    throw e;
  }
}
const linesOf = (file: string): string[] => textOf(file).split(/\r?\n/);

/** What is wrong with the first of `named` (as written, relative to `base`) that is on
 *  another computer than `home`, or what `inside` finds in one that is not. */
function firstElsewhere(named: string[], base: string, home: string, inside: (path: string) => string | null = () => null): string | null {
  for (const text of named) {
    const path = resolve(base, text);
    const found = onOtherComputerThan([home], path) ? farAway(text) : inside(path);
    if (found !== null) return found;
  }
  return null;
}

/** The object stores a store borrows from (info/alternates), and theirs. */
function alternateElsewhere(objects: string, home: string, depth = 0): string | null {
  const file = join(objects, "info", "alternates");
  const named = linesOf(file).filter((line) => line !== "" && !line.startsWith("#"));
  // Git undoes C escapes in a quoted entry, and never writes one there itself.
  const escaped = named.find((line) => line.startsWith('"') && line.includes("\\"));
  if (escaped !== undefined) return unread(file, escaped);
  return firstElsewhere(named.map((line) => line.replace(/^"|"$/g, "")), objects, home, (path) => (depth < MAX_NAMED_DEPTH ? alternateElsewhere(path, home, depth + 1) : null));
}

interface Setting { key: string; value: string }

const SECTION = /^[ \t]*\[([A-Za-z0-9.-]+)(?:[ \t]+"[^"\\\]]*")?\][ \t]*(?:[#;].*)?$/;
const SETTING = /^[ \t]*([A-Za-z][A-Za-z0-9-]*)[ \t]*(?:=(.*))?$/;
const IGNORED = /^[ \t]*(?:[#;].*)?$/;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", b: "\b", '"': '"', "\\": "\\" };

/** A setting's value as git reads it, or null when it does not end on its line. */
function valueOf(raw: string): string | null {
  let value = "", quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') quoted = !quoted;
    else if (c === "\\") {
      const meant = ESCAPES[raw[++i] ?? ""];
      if (meant === undefined) return null;
      value += meant;
    } else if (!quoted && (c === "#" || c === ";")) break;
    else value += c;
  }
  return quoted ? null : value.trim();
}

/** The settings a config's text holds, keyed `section.name`, or its first line outside
 *  the plain subset. */
function settingsIn(text: string): Setting[] | { line: string } {
  const settings: Setting[] = [];
  let section: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (CONTROL.test(line)) return { line };
    if (IGNORED.test(line)) continue;
    const opened = SECTION.exec(line);
    if (opened) { section = opened[1].split(".")[0].toLowerCase(); continue; }
    const set = SETTING.exec(line), value = valueOf(set?.[2] ?? "");
    if (!set || value === null || section === null) return { line };
    settings.push({ key: `${section}.${set[1].toLowerCase()}`, value });
  }
  return settings;
}

/** Settings git never takes for a path: a remote's name or address, which only a fetch
 *  or a push goes to, and a person's name. */
const NOT_A_PATH = new Set([
  "remote.url", "remote.pushurl", "remote.pushdefault", "branch.remote", "branch.pushremote", "branch.description",
  "url.insteadof", "url.pushinsteadof", "submodule.url", "user.name", "user.email",
]);
const INCLUDES = new Set(["include.path", "includeif.path"]);

/** What a config file's settings name, and those of the files it includes. */
function configElsewhere(file: string, home: string, depth = 0): string | null {
  const settings = settingsIn(textOf(file));
  if (!Array.isArray(settings)) return unread(file, settings.line);
  const paths = settings.filter((s) => !NOT_A_PATH.has(s.key)).map((s) => ({ ...s, value: s.value.replace(/^:\(optional\)/, "").replace(/^~(?=[\\/])/, () => homedir()) }));
  const far = firstElsewhere(paths.map((s) => s.value), dirname(file), home);
  if (far !== null) return far;
  const included = paths.filter((s) => INCLUDES.has(s.key) && s.value !== "").map((s) => s.value);
  // `~name/` and `%(prefix)/` are folders only git works out.
  const unknown = included.find((path) => /^(?:~|%\()/.test(path)) ?? (depth >= MAX_NAMED_DEPTH ? included[0] : undefined);
  if (unknown !== undefined) return unread(file, unknown);
  return firstElsewhere(included, dirname(file), home, (path) => configElsewhere(path, home, depth + 1));
}

/** The git dir a `.git` file names, as written, or null for a folder or no such file. */
function pointerIn(dotGit: string): string | null {
  return /^gitdir:\s*(.+)$/m.exec(textOf(dotGit))?.[1].trim() ?? null;
}

/** The folder a git dir shares with its other worktrees, as `commondir` names it. */
const sharedBy = (gitDir: string): string => textOf(join(gitDir, "commondir")).trim() || ".";

/** What a git dir and its files name. */
function gitDirElsewhere(gitDir: string, home: string): string | null {
  return firstElsewhere([sharedBy(gitDir)], gitDir, home, (common) => alternateElsewhere(join(common, "objects"), home) ?? configElsewhere(join(common, "config"), home))
    ?? configElsewhere(join(gitDir, "config.worktree"), home);
}

/** Whether a folder's HEAD is one git reads; with any other it walks past the folder. */
const hasHead = (folder: string): boolean => /^(?:ref:\s*refs\/|[0-9a-f]{40})/i.test(textOf(join(folder, "HEAD")));

/** Whether git takes `folder` for a git dir. Asks for what `commondir` names, so only
 *  of a folder already judged. */
function isGitDir(folder: string): boolean {
  const common = resolve(folder, sharedBy(folder));
  return hasHead(folder) && existsSync(join(common, "objects")) && existsSync(join(common, "refs"));
}

function entriesOf(folder: string): Dirent[] {
  try { return readdirSync(folder, { withFileTypes: true }); } catch { return []; }
}
const foldersIn = (folder: string): string[] => entriesOf(folder).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

/** What the repositories nested in a working tree name. Git asks each of them, tracked
 *  or not, for its HEAD, and runs itself in one that `git add` has recorded. */
function nestedElsewhere(root: string): string | null {
  const folders = [root];
  for (let i = 0; i < folders.length && i < SCANNED_FOLDERS; i++) {
    const folder = folders[i], entries = entriesOf(folder);
    if (i > 0 && entries.some((entry) => entry.name.toLowerCase() === ".git")) {
      const pointer = pointerIn(join(folder, ".git"));
      const far = firstElsewhere([pointer ?? ".git"], folder, root, (gitDir) => gitDirElsewhere(gitDir, root));
      if (far !== null) return far;
      if (pointer !== null || isGitDir(join(folder, ".git"))) continue;
    }
    folders.push(...entries.filter((entry) => entry.isDirectory() && !/^(?:\.git|node_modules)$/i.test(entry.name)).map((entry) => join(folder, entry.name)));
  }
  return null;
}

/** What the repository checked out at `root` has git visit beyond its own git dir. */
function visitedElsewhere(root: string, gitDir: string, command: string, depth: number): string | null {
  const common = resolve(gitDir, sharedBy(gitDir)), records = join(common, "worktrees");
  const worktrees = command === "worktree" ? foldersIn(records).map((id) => linesOf(join(records, id, "gitdir"))[0] ?? "") : [];
  const submodules = depth < MAX_NAMED_DEPTH ? linesOf(join(root, ".gitmodules")).flatMap((line) => /^\s*path\s*=\s*(.+)$/.exec(line)?.[1].replace(/"/g, "").trim() ?? []) : [];
  return firstElsewhere(worktrees, common, root)
    ?? firstElsewhere(submodules, root, root, (path) => (path !== root && existsSync(join(path, ".git")) ? repositoryElsewhere(path, "", depth + 1) : null))
    ?? (READS_WORK_TREE.has(command) ? nestedElsewhere(root) : null);
}

function repositoryElsewhere(start: string, command: string, depth = 0): string | null {
  for (let folder = resolve(start); ; folder = dirname(folder)) {
    const dotGit = join(folder, ".git"), pointer = pointerIn(dotGit), gitDir = resolve(folder, pointer ?? ".git");
    const far = firstElsewhere([pointer ?? ".git"], folder, folder, () => gitDirElsewhere(gitDir, folder));
    if (far !== null) return far;
    if (pointer !== null || isGitDir(gitDir)) return visitedElsewhere(folder, gitDir, command, depth);
    const bare = hasHead(folder) ? gitDirElsewhere(folder, folder) : null;
    if (bare !== null || isGitDir(folder)) return bare;
    if (dirname(folder) === folder) return null;
  }
}

/** Why git with `args` is not to be run in `cwd`, in words that follow "git was not run
 *  in <folder>: ", or null. */
export function gitElsewhere(cwd: string, args: readonly string[]): string | null {
  const { sub, rest, dirs } = gitCommand([...args]);
  const from = resolve(cwd, ...dirs);
  // Removing or moving a worktree runs git in it.
  const visited = sub === "worktree" && /^(?:remove|move)$/.test(rest[0] ?? "") ? rest.slice(1).filter((arg) => !arg.startsWith("-")).map((arg) => resolve(from, arg)) : [];
  return visited.reduce<string | null>((found, folder) => found ?? repositoryElsewhere(folder, "status"), repositoryElsewhere(from, sub));
}

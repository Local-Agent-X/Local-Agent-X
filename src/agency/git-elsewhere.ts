/**
 * Whether git run in a folder would be pointed at another computer by one of the few
 * files a repository names other places in. Git follows what they name, and on Windows
 * a look at such a place contacts that computer, so no runner starts git there
 * (refuseGitElsewhere, git-safety.ts). Read from the files, never from the places they
 * name; the computer the checkout is on is the owner's own.
 *
 * A PARTIAL guard, for those files only, each read by its fixed name: the `.git` file's
 * `gitdir:`, `commondir`, `objects/info/alternates`, the worktree records a
 * `git worktree` command visits, and the config, for settings written plainly on one
 * line. It never stops git over something it does not understand. Git can still follow:
 *   - a setting the reading skips (carried over lines, in a section named oddly);
 *   - a repository nested in the working tree, a submodule or one the index records;
 *   - a promisor remote, whenever an object is missing;
 *   - a junction or link on this computer that leads to a share;
 *   - the worktree records of a bare repository;
 *   - whatever the structure kit's own git is pointed at (src/app-scaffold/kit/);
 *   - the user's own config, and a place named inside a command a setting has git run.
 * Predicting git from a repository's files cannot be made complete. The complete answer
 * is to run the harness's git where it has no reach to other computers.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { onOtherComputerThan } from "../security/layer/local-path.js";
import { gitCommand } from "../security/layer/shell-git-argv.js";

/** How far a file that names another of its kind is followed; git stops at 5 to 10. */
const MAX_NAMED_DEPTH = 10;

function textOf(file: string): string {
  try { return readFileSync(file, "utf-8"); } catch { return ""; }
}
const linesOf = (file: string): string[] => textOf(file).split(/\r?\n/);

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

/** An alternates line as git reads it: a quoted one has its escapes undone, `\057` for a slash among them. */
function alternateNamed(line: string): string {
  if (!line.startsWith('"')) return line;
  return line.replace(/^"|"$/g, "").replace(/\\([0-7]{3}|.)/g, (_, code: string) => (code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : code));
}

/** The object stores a store borrows from (info/alternates), and theirs. */
function alternateElsewhere(objects: string, home: string, depth = 0): string | null {
  const named = linesOf(join(objects, "info", "alternates")).filter((line) => line !== "" && !line.startsWith("#")).map(alternateNamed);
  return firstElsewhere(named, objects, home, (path) => (depth < MAX_NAMED_DEPTH ? alternateElsewhere(path, home, depth + 1) : null));
}

interface Setting { key: string; value: string }

const SECTION = /^[ \t]*\[([A-Za-z0-9.-]+)(?:[ \t]+"[^"\\\]]*")?\](.*)$/;
const SETTING = /^[ \t]*([A-Za-z][A-Za-z0-9-]*)[ \t]*=(.*)$/;
const ESCAPES: Record<string, string> = { n: "\n", t: "\t", b: "\b", '"': '"', "\\": "\\" };

/** One line of a setting's value as git reads it: a `#` or `;` outside quotes ends it, and
 *  a backslash at its very end, in quotes or not, carries it over to the next line. */
function readLine(raw: string, quoted = false): { value: string | null; quoted: boolean; carries: boolean } {
  let value = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') quoted = !quoted;
    else if (c === "\\") {
      if (i === raw.length - 1) return { value: null, quoted, carries: true };
      const meant = ESCAPES[raw[++i]];
      if (meant === undefined) return { value: null, quoted, carries: false };
      value += meant;
    } else if (!quoted && (c === "#" || c === ";")) break;
    else value += c;
  }
  return { value: quoted ? null : value.trim(), quoted, carries: false };
}

/** The settings a config writes plainly, keyed `section.name`, on a line of their own or
 *  after their section's. Any other line is skipped, with the lines it carries over to
 *  and the settings of a section it opens. */
function plainSettings(file: string): Setting[] {
  const settings: Setting[] = [];
  let section: string | null = null, carried: { quoted: boolean } | null = null;
  for (let line of linesOf(file)) {
    if (carried !== null) {
      const more = readLine(line, carried.quoted);
      carried = more.carries ? more : null;
      continue;
    }
    while (/^[ \t]*\[/.test(line)) {
      const opened = SECTION.exec(line);
      section = opened?.[1].split(".")[0].toLowerCase() ?? null;
      line = opened?.[2] ?? "";
    }
    const set = SETTING.exec(line);
    if (!set) continue;
    const read = readLine(set[2]);
    if (read.carries) carried = read;
    else if (read.value && section !== null) settings.push({ key: `${section}.${set[1].toLowerCase()}`, value: read.value });
  }
  return settings;
}

/** Settings git never goes to as a path: a remote's name or address, which only a fetch
 *  or a push goes to, a person's name, and the folders the owner trusts. */
const NOT_A_PATH = new Set([
  "remote.url", "remote.pushurl", "remote.pushdefault", "branch.remote", "branch.pushremote", "branch.description",
  "url.insteadof", "url.pushinsteadof", "submodule.url", "user.name", "user.email", "safe.directory",
]);
const INCLUDES = new Set(["include.path", "includeif.path"]);

/** The path a setting names, without what git puts or takes off in front of one. */
function pathNamed({ key, value }: Setting): string {
  const path = value.replace(/^:\(optional\)/, "").replace(/^%\(prefix\)\//, "").replace(/^~(?=[\\/])/, () => homedir());
  return key === "extensions.refstorage" ? path.replace(/^[a-z]+:\/\//i, "") : path;
}

/** What a config file's settings name, and those of the files it includes. */
function configElsewhere(file: string, home: string, depth = 0): string | null {
  const settings = plainSettings(file).filter((s) => !NOT_A_PATH.has(s.key));
  const far = firstElsewhere(settings.map(pathNamed), dirname(file), home);
  if (far !== null || depth >= MAX_NAMED_DEPTH) return far;
  const included = settings.filter((s) => INCLUDES.has(s.key)).map(pathNamed);
  return firstElsewhere(included, dirname(file), home, (path) => configElsewhere(path, home, depth + 1));
}

/** The git dir the text of a `.git` file names, as written, or null. */
export function gitDirNamed(text: string): string | null {
  return /^gitdir:\s*(.+)$/m.exec(text)?.[1].trim() ?? null;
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

/** The folders of a repository's linked worktrees, as its records name them. */
function worktreeElsewhere(gitDir: string, home: string): string | null {
  const common = resolve(gitDir, sharedBy(gitDir)), records = join(common, "worktrees");
  let ids: string[];
  try { ids = readdirSync(records); } catch { return null; }
  return firstElsewhere(ids.map((id) => linesOf(join(records, id, "gitdir"))[0]), common, home);
}

function repositoryElsewhere(start: string, visitsWorktrees: boolean): string | null {
  for (let folder = resolve(start); ; folder = dirname(folder)) {
    const dotGit = join(folder, ".git"), pointer = gitDirNamed(textOf(dotGit)), gitDir = resolve(folder, pointer ?? ".git");
    const far = firstElsewhere([pointer ?? ".git"], folder, folder, () => gitDirElsewhere(gitDir, folder));
    if (far !== null) return far;
    if (pointer !== null || isGitDir(gitDir)) return visitsWorktrees ? worktreeElsewhere(gitDir, folder) : null;
    const bare = hasHead(folder) ? gitDirElsewhere(folder, folder) : null;
    if (bare !== null || isGitDir(folder) || dirname(folder) === folder) return bare;
  }
}

/** The place on another computer that git with `args` in `cwd` would be pointed at, as
 *  the repository's own files write it, or null. */
export function gitElsewhere(cwd: string, args: readonly string[]): string | null {
  const { sub, rest, dirs } = gitCommand([...args]);
  const from = resolve(cwd, ...dirs), far = repositoryElsewhere(from, sub === "worktree");
  if (far !== null || sub !== "worktree" || !/^(?:remove|move)$/.test(rest[0] ?? "")) return far;
  // Removing or moving a worktree runs git in it.
  return rest.slice(1).filter((arg) => !arg.startsWith("-"))
    .reduce<string | null>((found, folder) => found ?? repositoryElsewhere(resolve(from, folder), false), null);
}

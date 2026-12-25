/**
 * Data Lineage — the credential files a shell command READS.
 *
 * Every path the command names is placed as the shell will place it, then
 * judged by where it is. Judged as written, `cat .env` typed in a project's own
 * folder named no credential file (only a word with a separator counted as a
 * path), `cd ~/.aws && cat credentials` read as a file called "credentials",
 * and under Git Bash `cat /c/app/.env` was a file that did not exist, so its
 * output passed as the command's own work (2026-12-25).
 *
 * The reading is the one the worktree fence and the delete proofs share:
 * proofText for the command's text (Git Bash's `/c/…`, a name assigned one
 * literal), positionsWithCwd for the folder each command runs in,
 * splitNestedCommands for `$(…)`, subshells and groups.
 */

import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { positionsWithCwd, type PlacedPosition } from "../security/layer/shell-delete-targets.js";
import { commandPositions, type CommandPosition } from "../security/layer/shell-command-positions.js";
import { shellGlobMatches } from "../security/layer/shell-glob.js";
import { splitNestedCommands } from "../security/layer/shell-nested-commands.js";
import { searchPatternOperand } from "../security/layer/search-pattern-operand.js";
import { proofText } from "../tool-execution/shell-proof-text.js";
import { isSensitivePath } from "./paths.js";

// Commands whose output never carries a byte of their path operands' CONTENTS:
// they answer about the name (exists, ignored, size, type, tracked) or move,
// create, remove or re-permission the file. Every other command word — cat,
// head, sed, awk, openssl, an interpreter, an unknown binary — is taken to
// read the operand. `git check-ignore -v .env` names the file; it does not
// read it, and on 2026-09-28 naming it withheld the whole of a three-command
// output that held no credential byte.
const NAME_ONLY_BINS: ReadonlySet<string> = new Set([
  "ls", "dir", "test", "[", "stat", "file", "du", "find", "realpath", "readlink", "dirname", "basename",
  "touch", "chmod", "chown", "chgrp", "mkdir", "rmdir", "rm", "unlink", "echo", "printf", "wc",
  "which", "where", "whereis",
]);
const GIT_NAME_ONLY: ReadonlySet<string> = new Set([
  "check-ignore", "ls-files", "add", "rm", "mv", "status", "restore", "checkout", "update-index", "check-attr", "commit",
]);
// A shell's operands are the body it re-parses (walked as its own positions)
// or a script to run; the shell itself prints nothing of them.
const SHELL_BINS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh", "ash", "cmd", "powershell", "pwsh"]);
const GREP_BINS: ReadonlySet<string> = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
// grep prints matching LINES unless one of these makes it print names or counts.
const GREP_NAME_ONLY_FLAGS = /^(?:-[a-zA-Z]*[lLcq][a-zA-Z]*|--files-with(?:out)?-match(?:es)?|--count|--quiet|--silent)$/;
// Their first operand is a program, and `.key` is one (`jq .key config.json`).
const JSON_QUERY_BINS: ReadonlySet<string> = new Set(["jq", "yq", "gojq", "jaq"]);
/** An option naming what a command is to leave alone. */
const LEAVES_OUT = /^--(?:exclude|ignore)(?:-[a-z]+)*(?:=|$)/;

function readsOperands(p: CommandPosition): boolean {
  const args = p.words.slice(p.at + 1);
  if (NAME_ONLY_BINS.has(p.bin) || SHELL_BINS.has(p.bin)) return false;
  if (p.bin === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    return !(sub !== undefined && GIT_NAME_ONLY.has(sub));
  }
  if (GREP_BINS.has(p.bin)) return !args.some((a) => GREP_NAME_ONLY_FLAGS.test(a));
  return true;
}

/** The words of a command that can name a file it reads: its operands and
 *  options, less a search pattern, a query program and what it leaves out. */
function fileWords(p: CommandPosition): string[] {
  if (!readsOperands(p)) return [];
  let program = searchPatternOperand(p.words, p.at, p.bin);
  if (JSON_QUERY_BINS.has(p.bin) && !p.words.some((w) => /^(?:-[a-zA-Z]*f|--from-file)$/.test(w))) {
    program = p.words.findIndex((w, i) => i > p.at && !w.startsWith("-"));
  }
  return p.words.filter((w, i) => i > p.at && i !== program && !LEAVES_OUT.test(w) && !/^--(?:exclude|ignore)(?:-[a-z]+)*$/.test(p.words[i - 1]));
}

/** Each path one word can name: `{a,b}` and PowerShell's `a,b` lists, an
 *  option's value (`--env-file=.env`, `-Path:.env`, dd's `if=.env`), curl's
 *  `@.env`. */
function pathsIn(word: string, depth = 0): string[] {
  const bare = word.replace(/^\(+/, "").replace(/\)+$/, "");
  const brace = depth < 4 ? /^([^{}]*)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(bare) : null;
  if (brace) return brace[2].split(",").slice(0, 16).flatMap((part) => pathsIn(brace[1] + part + brace[3], depth + 1));
  const value = /^(?:-[^\s=:\\/]*[=:]|\w+=)(.+)$/s.exec(bare)?.[1] ?? bare;
  const named = value.startsWith("@") ? value.slice(1) : value;
  return named.includes(",") ? [named, ...named.split(",").map((s) => s.trim())] : [named];
}

/** The home folder and the current one, as either shell and cmd spell them. */
const HOME = /^(?:~|\$HOME|\$\{HOME\}|\$env:(?:USERPROFILE|HOME)|%USERPROFILE%)(?=$|[\\/])/i;
const HERE = /^(?:\$PWD|\$\{PWD\}|%CD%)(?=$|[\\/])/i;
const EXPANDS = /[$`]|%\w+%/;
const GLOB = /[*?[\]]/;
const REMOTE = /^[a-z][a-z0-9+.-]+:\/\//i;

/**
 * Is `path`, as {@link sensitivePathsReadByCommand} returned it, the file the
 * command opened? One it could not place (an expansion, a `cd` nobody can
 * follow, a file inside a git revision) comes back as written: where it is, and
 * so what its bytes are, is not known.
 */
export function isPlacedPath(path: string): boolean {
  if (!isAbsolute(path) || EXPANDS.test(path) || GLOB.test(path)) return false;
  // A `/x` path Git Bash did not map to a drive is in its own tree, not at C:\x.
  return process.platform !== "win32" || !path.startsWith("/");
}

/** A path on another machine: nothing here holds its bytes. */
export const isRemotePath = (path: string): boolean => REMOTE.test(path);

const statOf = (path: string) => { try { return statSync(path); } catch { return null; } };

/** The files a glob in the last segment of `path` names now: itself when its
 *  folder cannot be read, or when it names none. */
function expandGlob(path: string): string[] {
  const pattern = basename(path);
  const dir = dirname(path);
  // `cat *` and `grep x *` name files by the hundred. Only a pattern that is
  // itself a credential file's shape, or that asks for dotfiles, is expanded.
  if (!pattern.startsWith(".") && !isSensitivePath(path.replace(/[*?]/g, ""))) return [];
  let found: string[] = [];
  if (isPlacedPath(dir) && (pattern.match(/\*/g)?.length ?? 0) <= 4) {
    try { found = shellGlobMatches(pattern, readdirSync(dir)); } catch { /* unreadable: judged as written */ }
  }
  if (found.length > 0) return found.map((name) => join(dir, name));
  return isSensitivePath(path.replace(/[*?]/g, "")) ? [path] : [];
}

interface Folder { cwd: string | null | undefined; asWritten?: string }

/** `written` as the credential files it names from `folder`, placed where that
 *  can be done and as written where it cannot. */
function credentialFilesAt(written: string, folder: Folder, placing: boolean): string[] {
  const path = placing ? written.replace(HOME, () => homedir()).replace(HERE, () => folder.cwd ?? "$PWD") : written.replace(/^~(?=$|[\\/])/, () => homedir());
  const relative = !isAbsolute(path) && !EXPANDS.test(path) && !REMOTE.test(path);
  const at = placing && relative && folder.cwd ? resolve(folder.cwd, path) : path;
  // A sentence that ends in a file's name (`-m "rotate server.key"`) names no file.
  if (relative && /\s/.test(path) && !/[\\/]/.test(path) && !(isAbsolute(at) && statOf(at)?.isFile())) return [];
  // `HEAD:.env` is the file inside a git revision, `box:.env` one on another host.
  const inside = /^[^\\/:]{2,}:(.+)$/s.exec(path);
  if (inside && !REMOTE.test(path)) return isSensitivePath(inside[1]) ? [path] : [];
  if (GLOB.test(basename(at))) return expandGlob(at).filter(isSensitivePath);
  // Where the last `cd` could not be placed, or may have failed, the folder it
  // names still says what the file is: `cd "$X/.ssh"; cat config`.
  const named = relative && folder.asWritten !== undefined ? `${folder.asWritten.replace(HOME, () => homedir())}/${path}` : null;
  if (isSensitivePath(at)) {
    if (!placing || !isPlacedPath(at)) return [placing ? at : written];
    // The shell's home can be another than this process's: with nothing there,
    // where the file is was a guess.
    return [HOME.test(written) && !statOf(at) ? written : resolve(at)];
  }
  return named !== null && isSensitivePath(named) ? [named] : [];
}

/** Every command of `text`, nested ones included, with the folder each runs in. */
function placedCommands(text: string, cwd: string | undefined, depth: number, out: PlacedPosition[], bare: Array<{ target: string } & Folder>): void {
  const split = splitNestedCommands(text);
  const line = split.unreadable ? text : split.line;
  const lands = (dir: string) => statOf(dir)?.isDirectory() === true;
  const bareNamesRelative = !process.env.CDPATH && !/\bCDPATH\b/.test(text);
  const placed = positionsWithCwd(line, cwd, lands, bareNamesRelative);
  for (const p of placed) out.push(p);
  for (const r of commandPositions(line).bareRedirections) if (r.op === "<" || r.op === "<>") bare.push({ target: r.target, cwd });
  if (split.unreadable || depth >= 6) return;
  // A nested command runs in the folder its line had reached, which is one
  // folder unless the line moves.
  const moves = placed.some((p) => p.cwd !== cwd || p.asWritten !== undefined);
  const inner = moves ? soleFolder(placed) : cwd;
  for (const body of split.bodies) {
    const from = out.length;
    placedCommands(body, inner ?? undefined, depth + 1, out, bare);
    if (inner === null) for (let i = from; i < out.length; i++) out[i].cwd ??= null;
  }
}

/** The one folder every command after a `cd` runs in, or null. */
function soleFolder(placed: readonly PlacedPosition[]): string | null {
  const folders = new Set(placed.map((p) => p.cwd));
  const [only] = folders;
  return folders.size === 1 && typeof only === "string" ? only : null;
}

/**
 * The sensitive paths a shell command READS: the operands and option values of
 * a command position whose output can carry the file's bytes, plus any `< path`
 * stdin redirect. A path that is only NAMED — the operand of a query command
 * like `git check-ignore`, `ls`, `test -f`, `grep -l`, a search pattern, or a
 * `> path` write target — is not a read. A `bash -c "cat …"` body, a `$(cat …)`
 * and a subshell are walked too.
 *
 * With `cwd`, the folder the shell starts in, each is returned as the absolute
 * path the shell opens, or as written when it cannot be placed
 * ({@link isPlacedPath}). Without it they are returned as written (quotes
 * removed, `~` unexpanded). Deduped, in order.
 */
export function sensitivePathsReadByCommand(command: string, cwd?: string): string[] {
  if (!command) return [];
  const text = proofText(command).replace(/\$\(\s*pwd\s*\)|`\s*pwd\s*`/g, "$PWD");
  const placed: PlacedPosition[] = [];
  const bare: Array<{ target: string } & Folder> = [];
  placedCommands(text, cwd, 0, placed, bare);
  const found = new Set<string>();
  const consider = (word: string, folder: Folder) => {
    for (const path of pathsIn(word)) for (const file of credentialFilesAt(path, folder, cwd !== undefined)) found.add(file);
  };
  for (const { position: p, ...folder } of placed) {
    // An input redirection reads its file whatever the command is; a `>`
    // target is written, never read; `<<`/`<<<` name no file; `2>&1` an fd.
    for (const r of p.redirections) if (r.op === "<" || r.op === "<>") consider(r.target, folder);
    for (const word of fileWords(p)) consider(word, folder);
  }
  for (const { target, ...folder } of bare) consider(target, folder);
  return [...found];
}

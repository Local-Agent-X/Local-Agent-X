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
 * splitNestedCommands for `$(…)`, subshells and groups, readSourceText to leave
 * out a heredoc that is only text (`cat > README <<EOF … cat .env … EOF`).
 */

import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { positionsWithCwd, type PlacedPosition } from "../security/layer/shell-delete-targets.js";
import { commandPositions, type CommandPosition } from "../security/layer/shell-command-positions.js";
import { shellGlobMatches } from "../security/layer/shell-glob.js";
import { isEnvTemplate } from "../security/layer/sensitive-paths.js";
import { splitNestedCommands } from "../security/layer/shell-nested-commands.js";
import { readSourceText } from "../security/layer/shell-source-text.js";
import { searchPatternOperand } from "../security/layer/search-pattern-operand.js";
import { proofText } from "../security/layer/shell-proof-text.js";
import { cmdletPath } from "../security/layer/shell-lex.js";
import { containersOf, COPY_BINS, MAX_WAYS, numberPipelines, reshapes, waysToReshape, type CommandStage, type Folder, type Walk } from "./command-pipelines.js";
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
  "which", "where", "whereis", "tee", "zip", "code", "md5sum", "sha1sum", "sha256sum", "sha512sum", "shasum", "get-filehash",
  "test-path", "resolve-path", "split-path", "get-childitem", "gci", "get-item", "gi", "remove-item", "ri", "del", "erase", "new-item", "ni",
  "set-content", "sc", "add-content", "ac", "out-file", "clear-content",
]);
// Commands that show their operands' text. Anything else that takes a key file
// (`curl --key client.key`, `tar czf b.tgz credentials.json`, `openssl x509
// -in cert.pem -noout`) uses it, and prints it only sometimes.
const PRINTS_BINS: ReadonlySet<string> = new Set([
  "cat", "tac", "nl", "head", "tail", "less", "more", "bat", "batcat", "type", "get-content", "gc", "select-string", "sls", "sed", "awk", "gawk", "mawk",
  "sort", "uniq", "cut", "paste", "tr", "column", "fold", "rev", "dd", "iconv", "strings", "xxd", "od", "hexdump", "base64", "base32", "diff", "comm",
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "jq", "yq", "gojq", "jaq", "git", "cp", "copy", "copy-item",
]);
const GIT_NAME_ONLY: ReadonlySet<string> = new Set([
  "check-ignore", "ls-files", "add", "rm", "mv", "status", "restore", "checkout", "update-index", "check-attr", "commit", "ls-tree",
]);
// A shell's operands are the body it re-parses (walked as its own positions)
// or a script to run; the shell itself prints nothing of them.
const SHELL_BINS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh", "ash", "cmd", "powershell", "pwsh"]);
const GREP_BINS: ReadonlySet<string> = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
// grep prints matching LINES unless one of these makes it print names or counts.
const GREP_NAME_ONLY_FLAGS = /^(?:-[a-zA-Z]*[lLcq][a-zA-Z]*|--files-with(?:out)?-match(?:es)?|--count|--quiet|--silent)$/;
// Their first operand is a program, and `.key` is one (`jq .key config.json`).
const JSON_QUERY_BINS: ReadonlySet<string> = new Set(["jq", "yq", "gojq", "jaq"]);
const LOOP_ENDS: ReadonlySet<string> = new Set(["done", "fi", "esac", "}"]);

/** An option naming what a command is to leave alone. */
const LEAVES_OUT = /^--(?:exclude|ignore)(?:-[a-z]+)*(?:=|$)/;

function readsOperands(p: CommandPosition): boolean {
  const args = p.words.slice(p.at + 1);
  if (NAME_ONLY_BINS.has(p.bin) || SHELL_BINS.has(p.bin)) return false;
  if (p.bin === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    // Both list commits, and print a file's text only when asked for the patch.
    if (sub === "log" || sub === "stash") return args.some((a) => /^(?:-p|-u|--patch|-G.*|-L.*)$/.test(a));
    return !(sub !== undefined && GIT_NAME_ONLY.has(sub));
  }
  if (p.bin === "gh") return !/^(?:secret|variable)$/.test(args[0] ?? "");
  if (p.bin === "sed") return !args.some((a) => /^(?:-[a-zA-Z]*i|--in-place)/.test(a));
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

/** A word that expands to more than this names its pieces instead, each judged
 *  on its own: `{a,b}` forty times over is a billion words. */
const MAX_BRACED = 64;

/** The words `{a,b}` in one makes, as the shell expands it. */
function bracesIn(word: string): string[] {
  if (!word.includes("{") || !word.includes(",")) return [word];
  let words = [""];
  for (const part of word.split(/(\{[^{}]*,[^{}]*\})/)) {
    const choices = /^\{.*,.*\}$/s.test(part) ? part.slice(1, -1).split(",") : [part];
    if (words.length * choices.length > MAX_BRACED) return word.split(/[{},]/).filter(Boolean).slice(0, 4096);
    words = words.flatMap((w) => choices.map((c) => w + c));
  }
  return words;
}

/** Each path one word can name: `{a,b}` and PowerShell's `a,b` lists, an
 *  option's value (`--env-file=.env`, `-Path:.env`, dd's `if=.env`), curl's
 *  `@.env`. */
function pathsIn(word: string): string[] {
  return bracesIn(word.replace(/^\(+/, "").replace(/\)+$/, "")).flatMap(pathsInWord);
}

function pathsInWord(bare: string): string[] {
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

const statOf = (path: string) => { try { return statSync(path); } catch { return null; } };

/** The files a glob in the last segment of `path` names now: itself when its
 *  folder cannot be read, or when it names none. */
function expandGlob(path: string): string[] {
  const pattern = basename(path);
  const dir = dirname(path);
  // `cat *` and `grep x *` name files by the hundred. Only a pattern that is
  // itself a credential file's shape, or that asks for dotfiles, is expanded.
  if (!pattern.startsWith(".") && !kindOf(path.replace(/[*?]/g, ""))) return [];
  let found: string[] = [];
  if (isPlacedPath(dir) && (pattern.match(/\*/g)?.length ?? 0) <= 4) {
    try { found = shellGlobMatches(pattern, readdirSync(dir)); } catch { /* unreadable: judged as written */ }
  }
  if (found.length > 0) return found.map((name) => join(dir, name));
  return kindOf(path.replace(/[*?]/g, "")) === "sensitive" ? [path] : [];
}

/** A file a command reads: one a rule about credentials turns on. */
export interface CommandRead {
  /** The absolute path the shell opens, or as written when it cannot be placed
   *  ({@link isPlacedPath}). */
  path: string;
  /** What it is: a credential file, or a dotenv template, which is none. */
  kind: "sensitive" | "template";
  /** The command shows the text of its operands, rather than using them. */
  prints: boolean;
  /** Named with no separator (`server.key`), so only its name says what it is. */
  bare: boolean;
  /** Each way the file's text reaches a program that reshapes it: the stages it
   *  goes through first, the one that reads it included. Absent when none does. */
  reshapedAfter?: CommandStage[][];
  /** The command was too long to read, so nothing else about it is known. */
  unread?: true;
}

type Judged = Pick<CommandRead, "path" | "kind">;
const kindOf = (path: string): CommandRead["kind"] | null => (isEnvTemplate(path) ? "template" : isSensitivePath(path) ? "sensitive" : null);
const judged = (path: string, by = path): Judged[] => { const kind = kindOf(by); return kind ? [{ path, kind }] : []; };

/** `written` as the credential files it names from `folder`, placed where that
 *  can be done and as written where it cannot. */
function filesAt(written: string, folder: Folder, placing: boolean): Judged[] {
  const path = placing ? written.replace(HOME, () => homedir()).replace(HERE, () => folder.cwd ?? "$PWD") : written.replace(/^~(?=$|[\\/])/, () => homedir());
  const relative = !isAbsolute(path) && !EXPANDS.test(path) && !REMOTE.test(path);
  const at = placing && relative && folder.cwd ? resolve(folder.cwd, path) : path;
  // A sentence that ends in a file's name (`-m "rotate server.key"`) names no file.
  if (relative && /\s/.test(path) && !/[\\/]/.test(path) && !(isAbsolute(at) && statOf(at)?.isFile())) return [];
  // `HEAD:.env` is the file inside a git revision, `box:.env` one on another host.
  const inside = /^[^\\/:]{2,}:(.+)$/s.exec(path);
  if (inside && !REMOTE.test(path)) return judged(path, inside[1]);
  if (GLOB.test(basename(at))) return expandGlob(at).flatMap((file) => judged(file));
  const kind = kindOf(at);
  if (kind) {
    if (!placing || !isPlacedPath(at)) return [{ path: placing ? at : written, kind }];
    // The shell's home can be another than this process's: with nothing there,
    // where the file is was a guess.
    return [{ path: HOME.test(written) && !statOf(at) ? written : resolve(at), kind }];
  }
  // Where the last `cd` could not be placed, or may have failed, the folder it
  // names still says what the file is: `cd "$X/.ssh"; cat config`.
  return relative && folder.asWritten !== undefined ? judged(`${folder.asWritten.replace(HOME, () => homedir())}/${path}`) : [];
}

/** Every command of `text`, nested ones included, with the folder each runs in. */
function placedCommands(text: string, cwd: string | undefined, depth: number, out: Walk, container: readonly number[] | null = []): void {
  const split = splitNestedCommands(text);
  const line = split.unreadable ? text : split.line;
  const lands = (dir: string) => statOf(dir)?.isDirectory() === true;
  const bareNamesRelative = !process.env.CDPATH && !/\bCDPATH\b/.test(text);
  const placed = positionsWithCwd(line, cwd, lands, bareNamesRelative);
  const ownFrom = out.placed.length;
  numberPipelines(placed, container, out);
  const own = out.placed.slice(ownFrom);
  for (const r of commandPositions(line).bareRedirections) if (r.op === "<" || r.op === "<>") out.bare.push({ target: r.target, cwd });
  if (split.unreadable || depth >= 6) return;
  // A nested command runs in the folder its line had reached, which is one
  // folder unless the line moves.
  const moves = placed.some((p) => p.cwd !== cwd || p.asWritten !== undefined);
  const inner = moves ? soleFolder(placed) : cwd;
  const containers = containersOf(split.bodies, line, own);
  for (const [n, body] of split.bodies.entries()) {
    const from = out.placed.length;
    placedCommands(body, inner ?? undefined, depth + 1, out, containers[n]);
    if (inner === null) for (let i = from; i < out.placed.length; i++) out.placed[i].cwd ??= null;
  }
}

/** The one folder every command after a `cd` runs in, or null. */
function soleFolder(placed: readonly PlacedPosition[]): string | null {
  const folders = new Set(placed.map((p) => p.cwd));
  const [only] = folders;
  return folders.size === 1 && typeof only === "string" ? only : null;
}

/**
 * Past this a command is not walked, which runs on the server's own thread.
 * Every credential file its text names anywhere counts as read, and withholds
 * the output: padding a command is no way around the masking. No shell takes
 * one this long on its command line anyway (32 K characters on Windows, 128 K
 * an argument on Linux).
 */
export const MAX_COMMAND_READ = 256 * 1024;

/** Every credential file the text of a command names, read or not. */
export function credentialFilesNamed(command: string, cwd: string | undefined): CommandRead[] {
  const found = new Set<string>();
  for (const [word] of command.matchAll(/[^\s"'`;|&()<>=,{}@]{1,4096}/g)) if (isSensitivePath(word)) found.add(word);
  return [...found].slice(0, 64).map((word) => ({
    path: cwd !== undefined && !EXPANDS.test(word) && !REMOTE.test(word) ? resolve(cwd, word) : word, kind: "sensitive", prints: true, bare: false, unread: true,
  }));
}

/**
 * The credential files and dotenv templates a shell command READS: the operands
 * and option values of a command position whose output can carry the file's
 * bytes, plus any `< path` stdin redirect. A path that is only NAMED — the
 * operand of a query command like `git check-ignore`, `ls`, `test -f`, `grep
 * -l`, a search pattern, a `> path` write target, a heredoc's text — is not a
 * read. A `bash -c "cat …"` body, a `$(cat …)` and a subshell are walked too.
 * `cwd` is the folder the shell starts in; without it paths stay as written.
 */
export function filesReadByCommand(command: string, cwd?: string): CommandRead[] {
  if (!command) return [];
  if (command.length > MAX_COMMAND_READ) return credentialFilesNamed(command, cwd);
  const source = readSourceText(command);
  const walk: Walk = { placed: [], bare: [], into: new Map(), shellOf: new Map() };
  // A heredoc a shell runs is a command of its own; one that is text is not.
  for (const script of [source.command, ...source.scripts]) {
    placedCommands(proofText(script).replace(/\$\(\s*pwd\s*\)|`\s*pwd\s*`/g, "$PWD"), cwd, 0, walk);
  }
  const found = new Map<string, CommandRead>();
  const readBy = new Map<string, Set<number | null>>();
  const consider = (word: string, folder: Folder, prints: boolean, by: number | null) => {
    for (const written of pathsIn(word)) {
      const bare = !/[\\/]/.test(written);
      for (const file of filesAt(written, folder, cwd !== undefined)) {
        const before = found.get(file.path);
        readBy.set(file.path, (readBy.get(file.path) ?? new Set<number | null>()).add(by));
        found.set(file.path, { ...file, prints: prints || before?.prints === true, bare: bare && before?.bare !== false });
      }
    }
  };
  walk.placed.forEach(({ position: p, pipe: _pipe, ...folder }, i) => {
    const prints = PRINTS_BINS.has(p.bin);
    // An input redirection reads its file whatever the command is; a `>`
    // target is written, never read; `<<`/`<<<` name no file; `2>&1` an fd.
    // `done < .env` feeds the whole loop before it, whatever that does with it.
    const loop = LOOP_ENDS.has(p.bin);
    for (const r of p.redirections) if (r.op === "<" || r.op === "<>") consider(r.target, folder, prints || loop, loop ? null : i);
    for (const word of fileWords(p)) consider(cmdletPath(p.bin, word), folder, prints, i);
  });
  for (const { target, ...folder } of walk.bare) consider(target, folder, true, null);
  const reshaping = walk.placed.flatMap((p, i) => (reshapes(p.position) ? [i] : []));
  if (reshaping.length === 0) return [...found.values()];
  return [...found.values()].map((r) => {
    const by = [...readBy.get(r.path)!];
    // One way straight through says as much as thousands to work out.
    const ways = !r.prints && !by.some((i) => i !== null && COPY_BINS.has(walk.placed[i].position.bin)) ? [] : by.length * reshaping.length > MAX_WAYS ? [[]] : by.flatMap((i) => waysToReshape(i, reshaping, walk));
    return ways.length > 0 ? { ...r, prints: true, reshapedAfter: ways } : r;
  });
}

/** The paths of the credential files a command reads ({@link filesReadByCommand}):
 *  absolute, or as written without `cwd` and where one cannot be placed. */
export function sensitivePathsReadByCommand(command: string, cwd?: string): string[] {
  return filesReadByCommand(command, cwd).filter((r) => r.kind === "sensitive").map((r) => r.path);
}

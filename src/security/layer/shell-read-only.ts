// Does this shell command only read? True when every command in it, nested
// ones included, is a program that reads and prints (git log, ls, cat, grep,
// date, ...) called without the arguments that make it write, and nothing is
// redirected anywhere but /dev/null or another stream.
//
// An allowlist, so an answer of true is a claim: a program not named here, an
// interpreter, a package script or a construct this reader cannot balance is
// false, and the caller treats the command as one that may change anything.
// Plan mode and a turn that answers a question read it (tools/plan-tools.ts):
// both refuse what changes something, and refusing every shell command left
// them unable to look. Live 2026-12-13 (op_chat_turn_af9129b869784f72): the
// owner asked "Eta?" about three workers; the command that would have read
// their branches (`git rev-list`, `git log`, `cat` of a timestamp file) was
// refused, and the answer was a guess from earlier rounds.
//
// Not a security boundary: it decides what a read-only mode lets through, and
// every call still passes the shell policy and the kernel after it.
//
// positionOnlyReads is the one answer to "does this command, by its program
// and arguments, change nothing?": the worktree fence (worktree-fence.ts)
// reads it too, judging redirections and the folder on its own.

import { commandPositions, type CommandPosition, type Redirection } from "./shell-command-positions.js";
import { runsNestedOutput, splitNestedCommands } from "./shell-nested-commands.js";
import { gitCommand } from "./shell-git-argv.js";

/** Nested commands and shell bodies deeper than this are not judged. */
const MAX_DEPTH = 4;

/** Programs and shell words that read, print or only steer the shell itself. */
const READERS = new Set([
  "ls", "dir", "cat", "head", "tail", "less", "more", "ag", "whereis", "sha512sum", "grep", "egrep", "fgrep", "rg", "wc", "cut", "sort", "uniq", "tr",
  "echo", "printf", "pwd", "date", "whoami", "hostname", "uname", "which", "where", "type", "file", "stat",
  "du", "df", "free", "uptime", "basename", "dirname", "realpath", "readlink", "test", "[", "[[", "]]",
  "true", "false", "printenv", "id", "ps", "pgrep", "tasklist", "jq", "diff", "cmp", "comm", "column", "nl",
  "tac", "rev", "fold", "expr", "seq", "sleep", "tree", "find", "sed", "awk", "gawk", "md5sum", "sha1sum",
  "sha256sum", "xxd", "od", "hexdump", "strings", "nproc", "netstat", "findstr", "git",
  // Words that change only the shell running the command, never anything after it.
  "cd", "pushd", "popd", "read", "export", "local", "declare", "set", "shopt", ":", "exit", "return",
  "break", "continue", "for", "fi", "done", "esac", "}",
]);

/** The arguments that make a reader write a file, run a program or set something. */
const WRITES_WITH: Record<string, (args: string[]) => boolean> = {
  find: (a) => a.some((w) => /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(w)),
  sed: (a) => a.some((w) => /^-[a-zA-Z]*i|^--in-place/.test(w) || /(?:^|[;{}\n/])\s*[wWe](?:\s|$)/.test(w)),
  awk: (a) => a.some((w) => /system\s*\(|[>|]|getline/.test(w)),
  sort: (a) => a.some((w) => /^-[a-zA-Z]*o|^--output/.test(w)),
  uniq: (a) => a.filter((w) => !w.startsWith("-")).length > 1,
  date: (a) => a.some((w) => /^-[a-zA-Z]*s|^--set/.test(w)),
  hostname: (a) => a.some((w) => !w.startsWith("-")),
  git: (a) => !gitReads(a),
};
WRITES_WITH.gawk = WRITES_WITH.awk;

/** True when `command` only reads (see the header). */
export function shellCommandOnlyReads(command: string): boolean {
  return onlyReads(command, 0);
}

function onlyReads(command: string, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  // An empty substitution runs nothing; an empty command is not a read.
  if (!command.trim()) return depth > 0;
  const split = splitNestedCommands(command);
  if (split.unreadable) return false;
  if (!split.bodies.every((body) => onlyReads(body, depth + 1))) return false;
  const walk = commandPositions(split.line);
  if (walk.tooDeep || !walk.bareRedirections.every(redirectionReads)) return false;
  // A shell body (`bash -c "…"`) is judged as a whole command of its own.
  if (!walk.scripts.every((script) => onlyReads(script, depth + 1))) return false;
  return walk.positions.filter((p) => p.depth === 0).every(positionReads);
}

function positionReads(position: CommandPosition): boolean {
  const { words, at, bin, redirections } = position;
  if (!redirections.every(redirectionReads)) return false;
  if (position.reparses) return true; // its body was judged above
  // A line of assignments runs nothing (`start=$(date +%s)`); its substitution was judged above.
  if (words.every((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w))) return true;
  if (runsNestedOutput(words)) return false;
  // `NAME=value cmd` can steer the program (a pager, an external diff).
  if (words.slice(0, at).some((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w))) return false;
  return positionOnlyReads(position);
}

/** True when a command, by its program and arguments, changes nothing: a
 *  reader called without the arguments that make it write. Redirections and
 *  nested commands are the caller's to judge. */
export function positionOnlyReads(position: CommandPosition): boolean {
  if (!READERS.has(position.bin)) return false;
  return !WRITES_WITH[position.bin]?.(position.words.slice(position.at + 1));
}

/** Input from a file or a here-document, a stream duplicated onto another, or output thrown away. */
function redirectionReads(r: Redirection): boolean {
  if (r.op === "<" || r.op === "<<" || r.op === "<<<") return true;
  if (r.op === ">&" || r.op === "<&") return /^(?:\d+|-)$/.test(r.target);
  return /^(?:\/dev\/null|nul)$/i.test(r.target);
}

// Options git takes before its subcommand that change nothing. `-c` is not
// one: a config value can name a program git runs (a pager, a hook).
const GIT_SAFE_GLOBAL = /^(?:--no-pager|-P|--no-optional-locks|--git-dir=.+|--work-tree=.+)$/;

const listsOnly = (first: string) => (rest: string[]) => rest.length === 0 || rest[0] === first;

/** Git subcommands that read, and for the ones that also write, the calls that only read. */
const GIT_READS: Record<string, true | ((rest: string[]) => boolean)> = {
  status: true, log: true, show: true, diff: true, "rev-parse": true, "rev-list": true, "ls-files": true,
  "ls-tree": true, "cat-file": true, describe: true, shortlog: true, blame: true, grep: true, "merge-base": true,
  "for-each-ref": true, "name-rev": true, "count-objects": true, "show-ref": true, cherry: true, "range-diff": true,
  whatchanged: true, version: true, help: true, "check-ignore": true, "diff-tree": true, "diff-files": true, "diff-index": true,
  branch: (rest) => !rest.some((w) => /^(?:-[dDmMcCfu]|--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description))/.test(w))
    && (rest.every((w) => w.startsWith("-")) || rest.some((w) => /^(?:-l|--list|-a|--all|-r|--remotes|--contains|--no-contains|--merged|--no-merged|--points-at)$/.test(w))),
  tag: (rest) => rest.length === 0 || (rest.some((w) => w === "-l" || w === "--list") && !rest.some((w) => /^-[dasfm]$/.test(w))),
  worktree: (rest) => rest[0] === "list",
  stash: (rest) => rest[0] === "list" || rest[0] === "show",
  remote: (rest) => rest.every((w) => w === "-v" || w === "--verbose") || rest[0] === "get-url" || rest[0] === "show",
  config: (rest) => rest[0] === "get" || rest[0] === "list" || rest.some((w) => /^(?:--get|--get-all|--get-regexp|--list|-l)$/.test(w)),
  reflog: listsOnly("show"),
  notes: (rest) => rest[0] === "list" || rest[0] === "show",
};

/** A git call that only reads: safe global options, then a reading subcommand. */
function gitReads(args: string[]): boolean {
  const { sub, rest } = gitCommand(args);
  const globals = args.slice(0, args.length - rest.length - (sub ? 1 : 0));
  for (let i = 0; i < globals.length; i++) {
    if (globals[i] === "-C") { i++; continue; }
    if (!GIT_SAFE_GLOBAL.test(globals[i])) return false;
  }
  if (rest.some((w) => /^--output(?:=|$)/.test(w))) return false;
  const rule = GIT_READS[sub];
  return rule === true || (typeof rule === "function" && rule(rest));
}

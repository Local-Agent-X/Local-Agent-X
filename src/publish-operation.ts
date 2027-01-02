/**
 * publishOperation — is this tool call about to SHIP something? A git push, a
 * deploy, a package publish, a release. Sibling of destructiveOperationReason
 * (approval-decision.ts): that one asks "can this be undone?", this one asks
 * "will other people get what this call sends?". A hit sends the call through
 * the publish review gate (tool-execution/publish-review-gate.ts) before any
 * approval decision is made.
 *
 * Shell recognition walks every command position (security/layer/
 * shell-command-positions.ts — nested shell bodies included, the real command
 * word past wrappers) and matches argv, never a substring. Alongside it this
 * tracks the directory each position runs in (`cd x && git push`, `git -C x
 * push`, `vercel --cwd x`), because the review has to look at the repository
 * the command will actually publish from, and the variables the command sets
 * on the way (`export GIT_SSH_COMMAND=…; git push`), because a git push's
 * review has to know what it runs with.
 *
 * Cheap by construction: a call that is not a shell spawner costs one Set
 * lookup; a shell call costs one lex of its command line. Nothing here touches
 * the filesystem or spawns a process.
 */
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { commandPositions } from "./security/layer/shell-command-positions.js";
import { execBasename } from "./security/layer/shell-lex.js";
import { mapMsysDrivePath } from "./workspace/paths.js";
import { workspaceRoot } from "./config.js";
import { publishFactOf, shellCommandOf } from "./tool-registry.js";
import {
  assignedNames, gitRepoChange, matchPublishArgv, normalizeBin, pastAssignments, unwrapPackageRunner,
  type DeployUpload, type GitOption, type PublishKind,
} from "./publish-operation-table.js";
import { destinationOf, type PublishDestination } from "./publish-operation-destination.js";
import { cwdOf } from "./tool-execution/internal-args.js";

export type { PublishKind } from "./publish-operation-table.js";

export interface PublishOperation {
  kind: PublishKind;
  /** Short human label: `git push origin main`, `vercel --prod`, `npm publish`. */
  label: string;
  /** The tool call that runs it. */
  tool: string;
  /** The full command line (shell tools), for the card. */
  command?: string;
  /** Absolute directory the publishing command runs in. */
  cwd: string;
  /** The directory could not be worked out statically (`cd $DIR`). */
  cwdUncertain?: boolean;
  /** An earlier command in the same call that changes what this publish
   *  reads (`git commit` before a push): the repository the review would see
   *  is not the one it publishes from (publish-operation-table.ts gitRepoChange). */
  repoChangedBefore?: string;
  /** git-push: every earlier repo change in the call is a `git commit`, so all
   *  it can add to the push comes from the working tree, which the review can
   *  read before the commit exists (publish-review/change-set.ts). */
  commitsFromWorkingTree?: true;
  /** git-push: the arguments after `push`, verbatim. */
  pushArgs?: string[];
  /** git-push: git's own options before `push` (`-c k=v`, `--git-dir d`), in order. */
  gitOptions?: GitOption[];
  /** git-push: names of the variables set for it — assigned in front of git,
   *  set earlier in the command (`export`, `$env:`, cmd's `set`), or passed in
   *  the tool's own `env` argument. */
  gitEnv?: string[];
  /** gh pr merge: the PR it names; gh release create: the tag. */
  explicitTarget?: string;
  /** What a deploy uploads, when its command names it (`firebase deploy --only`,
   *  `supabase functions deploy <name>`, `supabase db push`, `wrangler pages deploy
   *  <directory>`). The review reads only those files when it can name them all
   *  (publish-review/change-set.ts uploadScope). */
  uploads?: DeployUpload;
  /** A deploy with `uploads`: the first earlier command of the same call that may
   *  write files (`npm run build`), so the folder on disk may not be what ships. */
  ranBefore?: string;
  /** A deploy or package publish: the places outside the directory it runs in that
   *  its arguments name (`../site`, an absolute path), as absolute paths. */
  alsoNames?: string[];
  /** The same, when one is known only to the shell (`$DIR`). */
  namesUnknownPlace?: true;
  /** A deploy or package publish: where it goes, told apart from the others. */
  destination?: PublishDestination;
  /** The word read as the folder to deploy that may instead be a command the
   *  table does not know (publish-operation-table.ts). */
  unrecognized?: string;
  /** A deploy tool's command nobody has listed (publish-operation-deploy-clis.ts). */
  unknownCommand?: string;
}

// A LAX tool whose whole purpose is to publish or deploy says so on its row
// (`publish: { kind }`). None exists today: deploys run through the shell (the
// CLIs above) or a connector's HTTP API. publish-operation.test.ts scans the
// rows for deploy/publish/release-shaped names and fails on any that declares
// neither a kind nor why it ships nothing, so the next one is classified on
// purpose.

/** The first publish this call would perform, or null. */
export function publishOperation(toolName: string, args: Record<string, unknown>): PublishOperation | null {
  return publishOperations(toolName, args)[0] ?? null;
}

/**
 * Every publish this call would perform, in command order. A compound command
 * (`git push && vercel --prod`) ships twice; the gate reviews both.
 */
export function publishOperations(toolName: string, args: Record<string, unknown>): PublishOperation[] {
  const tool = toolName.toLowerCase();
  const fact = publishFactOf(tool);
  if (fact && "kind" in fact) return [{ kind: fact.kind, label: tool, tool, cwd: baseCwd(args) }];
  // Every tool that runs a model-authored shell command (its row's commandArg).
  const command = shellCommandOf(tool, args);
  if (!command) return [];
  // process_start / process_restart run the command with extra variables.
  const toolEnv = args.env && typeof args.env === "object" && !Array.isArray(args.env) ? Object.keys(args.env) : [];
  return shellOperations(tool, command, baseCwd(args), toolEnv).publishes;
}

/** A `git commit` a call would make, and where. Not a publish: nothing leaves
 *  the machine. The commit review (tool-execution/commit-review-gate.ts) reads
 *  what it could contain before it is made. */
export interface CommitOperation {
  label: string;
  /** The tool call that runs it. */
  tool: string;
  /** The full command line. */
  command: string;
  /** Absolute directory the commit runs in. */
  cwd: string;
  /** The directory could not be worked out statically (`cd $DIR`). */
  cwdUncertain?: boolean;
}

/** Every `git commit` this call would make, in command order: the same walk
 *  of command positions that finds a publish. A dry run commits nothing. */
export function commitOperations(toolName: string, args: Record<string, unknown>): CommitOperation[] {
  const tool = toolName.toLowerCase();
  const command = shellCommandOf(tool, args);
  return command ? shellOperations(tool, command, baseCwd(args), []).commits : [];
}

/** Where the tool starts the command: the stamped worktree/session root
 *  (`_cwd`), an explicit `cwd` argument, else the workspace — the same anchor
 *  shell-tool.ts and process-session.ts use. */
function baseCwd(args: Record<string, unknown>): string {
  const cwd = cwdOf(args);
  if (cwd) return resolve(cwd);
  const root = workspaceRoot();
  if (typeof args.cwd === "string" && args.cwd) return resolveDir(root, args.cwd) ?? root;
  return root;
}

/** Resolve a directory word against `from`; null when it depends on runtime
 *  expansion (`$DIR`, `%DIR%`, `$(…)`, `-`). */
function resolveDir(from: string, dir: string): string | null {
  if (!dir || dir === "-" || /[$%`]/.test(dir)) return null;
  const msys = mapMsysDrivePath(dir);
  if (msys) return msys;
  if (dir === "~") return homedir();
  if (dir.startsWith("~/") || dir.startsWith("~\\")) return resolve(homedir(), dir.slice(2));
  return isAbsolute(dir) ? resolve(dir) : resolve(from, dir);
}

// Commands that change the directory for the rest of their shell body.
const CD_BINS = new Set(["cd", "pushd", "chdir", "set-location", "sl"]);
const CD_PATH_FLAGS = new Set(["-path", "-literalpath"]);

function cdTarget(words: string[], at: number): string | undefined {
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i];
    if (CD_PATH_FLAGS.has(w.toLowerCase())) return words[i + 1];
    if (w.startsWith("-") && w !== "-") continue;
    return w;
  }
  return "~";
}

// Statements that set a variable for the rest of their shell body: bash's
// export family, cmd's `set NAME=value`, and PowerShell's `$env:NAME = …`.
// Assignments with no command after them are the fourth form. The export
// family counts every NAME it names, with or without `=value`: the value can
// come from anywhere (`read V <<< x; export V`, `printf -v V x; declare -x V`).
const EXPORT_FAMILY = new Set(["export", "declare", "typeset", "readonly", "local"]);
const NAME_WORD = /^([A-Za-z_][A-Za-z0-9_]*)(?:\+?=|$)/;
const PS_ENV_ASSIGNMENT = /^\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?(\+?=)?/i;

/** The names an environment statement sets, or null when `words` is not one.
 *  `cmdAt` is the command word past the leading assignments (pastAssignments). */
function envStatement(words: string[], at: number, cmdAt: number, bin: string): string[] | null {
  if (EXPORT_FAMILY.has(bin)) {
    return [...assignedNames(words.slice(at, cmdAt)), ...words.slice(cmdAt + 1).flatMap((w) => NAME_WORD.exec(w)?.[1] ?? [])];
  }
  if (cmdAt === words.length || bin === "set") return assignedNames(words.slice(at));
  const ps = PS_ENV_ASSIGNMENT.exec(words[cmdAt]);
  return ps && (ps[2] || /^\+?=/.test(words[cmdAt + 1] ?? "")) ? [ps[1]] : null;
}

// Commands that write no file unless their output is sent to one.
const WRITES_NOTHING = new Set([
  "echo", "printf", "pwd", "ls", "dir", "cat", "type", "head", "tail", "grep", "test", "[", "true", ":", "which", "where", "sleep",
  "write-output", "write-host", "get-content", "get-childitem", "get-location", "test-path", "start-sleep",
]);
const KEEPS_NO_OUTPUT = /^(?:&?\d|\/dev\/null|nul|\$null)$/i;

const ELSEWHERE = /^(?:\.\.(?:[\\/]|$)|[\\/~]|[A-Za-z]:[\\/])|[$`]|[\\/]\.\.(?:[\\/]|$)/;

const isInside = (dir: string, place: string): boolean => {
  const way = relative(dir, place);
  return way !== ".." && !/^\.\.[\\/]/.test(way) && !isAbsolute(way);
};

/** The places outside the directory `from` that the arguments, or an option's
 *  `=value`, name. A word can look like one and still be inside: `C:/app` off
 *  Windows is a name in `from`. */
function placesNamed(args: readonly string[], dirArg: string | undefined, from: string): Pick<PublishOperation, "alsoNames" | "namesUnknownPlace"> {
  const named = args.map((word) => (word.startsWith("-") ? word.slice(word.indexOf("=") + 1) : word))
    .filter((value) => value !== dirArg && ELSEWHERE.test(value))
    .map((value) => resolveDir(from, value));
  const places = named.filter((place) => place !== null).filter((place) => !isInside(from, place));
  return { ...(places.length ? { alsoNames: places } : {}), ...(named.includes(null) ? { namesUnknownPlace: true as const } : {}) };
}

function shellOperations(tool: string, command: string, start: string, toolEnv: string[]): { publishes: PublishOperation[]; commits: CommitOperation[] } {
  const found: PublishOperation[] = [];
  const commits: CommitOperation[] = [];
  // The directory and the variables set so far, per nesting depth: a nested
  // shell body starts with its parent's, and a `cd` or `export` inside it does
  // not leak back out.
  const bodyAt: Array<{ dir: string; uncertain: boolean; env: string[] }> = [{ dir: start, uncertain: false, env: toolEnv }];
  // The first earlier git command that changes what a later publish reads,
  // at any depth: a commit inside `bash -c "…"` lands in the same repository.
  const earlier: { commits?: string; files?: string; onlyCommit?: boolean; ran?: string } = {};
  let lastDepth = 0;
  const { positions } = commandPositions(command);
  for (const [index, pos] of positions.entries()) {
    if (pos.depth > lastDepth) bodyAt[pos.depth] = { ...bodyAt[pos.depth - 1] };
    bodyAt.length = pos.depth + 1;
    lastDepth = pos.depth;
    const here = bodyAt[pos.depth];
    // The command word past any leading assignments: in `X=a/cd b` it is `b`.
    const cmdAt = pastAssignments(pos.words, pos.at);
    const bin = normalizeBin(execBasename(pos.words[cmdAt] ?? ""));
    const set = envStatement(pos.words, pos.at, cmdAt, bin);
    if (set) {
      bodyAt[pos.depth] = { ...here, env: [...here.env, ...set] };
      continue;
    }
    if (CD_BINS.has(bin)) {
      const target = cdTarget(pos.words, cmdAt);
      const next = target === undefined ? null : resolveDir(here.dir, target);
      bodyAt[pos.depth] = next ? { ...here, dir: next } : { ...here, uncertain: true };
      continue;
    }
    const at = unwrapPackageRunner(pos.words, cmdAt);
    const match = matchPublishArgv(pos.words, at);
    const ranBefore = earlier.ran;
    if (!(bin === "git" || WRITES_NOTHING.has(bin)) || pos.redirections.some((r) => r.op.includes(">") && !KEEPS_NO_OUTPUT.test(r.target))) earlier.ran ??= bin;
    if (!match) {
      const change = gitRepoChange(pos.words, cmdAt);
      if (change?.commits) {
        earlier.commits ??= change.command;
        earlier.onlyCommit = (earlier.onlyCommit ?? true) && change.command === "git commit";
      }
      if (change?.files) earlier.files ??= change.command;
      if (change?.command === "git commit" && !pos.words.slice(cmdAt).includes("--dry-run")) {
        const dir = change.dirArg === undefined ? here.dir : resolveDir(here.dir, change.dirArg);
        commits.push({ label: "git commit", tool, command, cwd: dir ?? here.dir, ...(here.uncertain || dir === null ? { cwdUncertain: true } : {}) });
      }
      continue;
    }
    const changedBefore = match.kind === "git-push" || match.kind === "release" ? earlier.commits : earlier.files;
    const dir = match.dirArg === undefined ? here.dir : resolveDir(here.dir, match.dirArg);
    const gitEnv = match.kind === "git-push" ? [...new Set([...here.env, ...(match.gitEnv ?? [])])] : [];
    found.push({
      kind: match.kind,
      label: match.label,
      tool,
      command,
      cwd: dir ?? here.dir,
      ...(here.uncertain || dir === null ? { cwdUncertain: true } : {}),
      ...(changedBefore ? { repoChangedBefore: changedBefore } : {}),
      ...(changedBefore && match.kind === "git-push" && earlier.onlyCommit ? { commitsFromWorkingTree: true as const } : {}),
      ...(match.pushArgs ? { pushArgs: match.pushArgs } : {}),
      ...(match.gitOptions ? { gitOptions: match.gitOptions } : {}),
      ...(gitEnv.length ? { gitEnv } : {}),
      ...(match.explicitTarget ? { explicitTarget: match.explicitTarget } : {}),
      ...(match.uploads ? { uploads: match.uploads, ...(ranBefore ? { ranBefore } : {}) } : {}),
      ...(match.unrecognized ? { unrecognized: match.unrecognized } : {}),
      ...(match.unknownCommand ? { unknownCommand: match.unknownCommand } : {}),
      ...(match.kind === "deploy" || match.kind === "package-publish" ? {
        ...placesNamed(pos.words.slice(at + 1), match.dirArg, dir ?? here.dir),
        destination: destinationOf(positions, index, at, dir ?? here.dir, here.env, command),
      } : {}),
    });
  }
  return { publishes: found, commits };
}

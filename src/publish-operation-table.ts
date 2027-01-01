/**
 * The table of commands that PUBLISH — ship code or artifacts to a place other
 * people consume. Read by publish-operation.ts, which owns the shell walk (the
 * command positions, the working directory each one runs in); this module only
 * answers "given this argv, starting at the real command word, is it a publish,
 * and of what kind?".
 *
 * Every matcher is argv-positional, never a substring: `git log`, `grep deploy`
 * and `echo "git push"` are not publishes, and a quoted argument that happens to
 * contain `npm publish` is one word, not a command.
 */
import { resolveRealArgv0Index } from "./security/layer/shell-lex.js";
import { flagValue, hasFlag, isHelp, isSwitchedOn, positionals } from "./publish-operation-argv.js";
import { matchVercel } from "./publish-operation-vercel.js";

export type PublishKind = "git-push" | "deploy" | "package-publish" | "release";

/** One of git's own options, given before the subcommand. */
export interface GitOption {
  /** As git reads it: `-c`, `-C`, `--git-dir`, `--no-pager`. */
  name: string;
  /** Its value: the next word, or what follows `=` on a long option. */
  value?: string;
}

export interface PublishMatch {
  kind: PublishKind;
  /** `git push`, `vercel deploy --prod`, `npm publish` — for the card. */
  label: string;
  /** git-push: the words after `push`, exactly as the agent wrote them. */
  pushArgs?: string[];
  /** git-push: git's own options before `push`, in order. */
  gitOptions?: GitOption[];
  /** git-push: names of the variables assigned in front of git on its own
   *  command (`GIT_SSH_COMMAND=… git push`, `env GIT_DIR=… git push`). */
  gitEnv?: string[];
  /** A directory the command itself selects (`git -C dir`, `vercel --cwd dir`). */
  dirArg?: string;
  /** gh pr merge: the PR it names; gh release create: the tag. */
  explicitTarget?: string;
  /** A deploy whose upload the command names, so its review can read just that
   *  (publish-review/change-set.ts uploadScope). */
  uploads?: DeployUpload;
  /** The first word of a command whose default is to deploy, when it is neither
   *  a known subcommand nor written as a path: a folder of that name, or a
   *  command newer than the table. The review looks (publish-review/change-set.ts). */
  unrecognized?: string;
}

/** What a deploy uploads, as its command names it. A deploy that names none uploads
 *  its working tree, which is what gets reviewed. */
export type DeployUpload =
  /** `firebase deploy --only a,b`: the targets (`remoteconfig`, `firestore:rules`). */
  | { tool: "firebase"; only: string[] }
  /** `supabase functions deploy [names]`: those functions, every one when none is named. */
  | { tool: "supabase"; what: "functions"; names: string[]; workdir?: string }
  /** `supabase db push`: the migrations. */
  | { tool: "supabase"; what: "migrations"; workdir?: string }
  /** `wrangler pages deploy <directory>`: that folder; none when the command names no single one. */
  | { tool: "wrangler"; directory?: string };

/** `NAME=value` or `NAME+=value`: a shell assignment; group 1 is the name. */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;

/** The names a run of assignment words sets. */
export function assignedNames(words: string[]): string[] {
  return words.flatMap((w) => ASSIGNMENT.exec(w)?.[1] ?? []);
}

/**
 * Index of the command a position runs when its first words are assignments
 * (`GIT_SSH_COMMAND=… git push`, `A=1 env git push`): the shell runs the word
 * after them, which the position walk does not skip. `words.length` when
 * nothing runs after them, so they stay set for the rest of the shell body.
 */
export function pastAssignments(words: string[], at: number): number {
  let i = at;
  while (i < words.length && ASSIGNMENT.test(words[i])) i++;
  if (i === at) return at;
  const real = resolveRealArgv0Index(words.slice(i));
  return real === null ? words.length : i + real;
}

/** Strip a Windows launcher extension (`vercel.cmd` is `vercel`) and a package
 *  runner's version pin (`npx vercel@latest` runs `vercel`). */
export function normalizeBin(bin: string): string {
  return bin.replace(/\.(cmd|bat|ps1)$/, "").replace(/(?<=.)@[^/]*$/, "");
}

// git's global options that take the NEXT word as their value (the long ones
// also take `=value`). One missing here hides the push: its value would be
// read as the subcommand.
const GIT_GLOBAL_VALUE_OPTS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source", "--shallow-file",
]);

/** git's own options before the subcommand, and the index of the subcommand. */
function gitInvocation(words: string[], at: number): { sub: number; gitOptions: GitOption[]; dirArg?: string } {
  let i = at + 1;
  let dirArg: string | undefined;
  const gitOptions: GitOption[] = [];
  while (i < words.length && words[i].startsWith("-")) {
    const w = words[i];
    const eq = w.startsWith("--") ? w.indexOf("=") : -1;
    const option: GitOption = eq > 0 ? { name: w.slice(0, eq), value: w.slice(eq + 1) }
      : GIT_GLOBAL_VALUE_OPTS.has(w) ? { name: w, value: words[++i] } : { name: w };
    if (option.name === "-C") dirArg = option.value;
    gitOptions.push(option);
    i++;
  }
  return { sub: i, gitOptions, dirArg };
}

const GIT_PUSH_VALUE_OPTS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

function matchGit(words: string[], at: number): PublishMatch | null {
  const { sub: i, gitOptions, dirArg } = gitInvocation(words, at);
  if (words[i] !== "push") return null;
  const pushArgs = words.slice(i + 1);
  // A dry run publishes nothing; --help prints a man page.
  if (isHelp(words, i + 1) || isSwitchedOn(words, i + 1, ["--dry-run", "-n"], GIT_PUSH_VALUE_OPTS)) return null;
  const gitEnv = assignedNames(words.slice(0, at));
  return {
    kind: "git-push", label: ["git push", ...pushArgs].join(" "), pushArgs, dirArg,
    ...(gitOptions.length ? { gitOptions } : {}),
    ...(gitEnv.length ? { gitEnv } : {}),
  };
}

/**
 * What a git command does to the repository a LATER publish in the same call
 * reads. The review runs before the call does, so it sees the repository as
 * it was: `git commit -am x && git push` was reviewed as "nothing new would
 * ship" and then pushed the new commit (session mobile-mvjn9t8k-e2p544,
 * 2026-10-22).
 *
 *   commits  it may add or move commits or refs, or change where a push
 *            connects: what a push or release sends is not what was reviewed.
 *   files    it may change the checked-out files a deploy or package uploads.
 *
 * Only reads, staging and the listing forms change neither. Every other
 * subcommand, an alias included, is taken to change both.
 */
export interface GitRepoChange {
  command: string;
  commits: boolean;
  files: boolean;
  /** The directory `-C` names, when the command gives one. */
  dirArg?: string;
}

const GIT_CHANGES_NOTHING = new Set([
  "status", "diff", "log", "show", "shortlog", "whatchanged", "rev-parse", "rev-list", "describe", "name-rev",
  "ls-files", "ls-remote", "ls-tree", "cat-file", "for-each-ref", "show-ref", "merge-base", "blame", "grep",
  "check-ignore", "count-objects", "var", "help", "version", "fetch", "push", "add", "rm", "mv",
]);
// Record commits or refs, or set where a push connects; the files stay.
const GIT_CHANGES_COMMITS = new Set([
  "commit", "tag", "branch", "notes", "update-ref", "symbolic-ref", "replace", "config", "remote",
]);
// Change the files; no commit or ref a push sends.
const GIT_CHANGES_FILES = new Set(["restore", "stash", "clean", "apply"]);
const GIT_READ_CONFIG = /^(?:--get(?:-all|-regexp|-urlmatch)?|-l|--list)$/;
const GIT_WRITE_CONFIG = /^(?:--(?:unset(?:-all)?|add|replace-all|rename-section|remove-section|edit)|-e)$/;
const GIT_INERT_CONFIG_SET = /^user\.(?:name|email)$/i;

function gitConfigReadsOnly(args: string[], named: string[]): boolean {
  if (named[0] === "get" || named[0] === "list" || args.some((a) => GIT_READ_CONFIG.test(a))) return true;
  if (args.some((a) => GIT_WRITE_CONFIG.test(a))) return false;
  return named.length === 1 || GIT_INERT_CONFIG_SET.test(named[0] ?? "");
}

/** The forms of the subcommands that otherwise change something which leave a
 *  later publish's content alone: listing, reading, deleting a local branch. */
function gitReadsOnly(sub: string, args: string[]): boolean {
  const named = positionals(args, 0);
  // Deleting a local branch never adds a commit or ref to what a later push
  // sends: `git branch -d agent/x && git push origin main` was held as UNKNOWN
  // (2026-10-26). A rename, copy or force-move (`-m`, `-c`, `-f` without a
  // delete) still changes a ref, so it still counts.
  if (sub === "branch" && args.some((a) => a === "--delete" || /^-[a-zA-Z]*[dD][a-zA-Z]*$/.test(a))) return true;
  if (sub === "branch" || sub === "tag") return named.length === 0;
  if (sub === "stash") return named[0] === "list" || named[0] === "show";
  if (sub === "remote") return named.length === 0 || named[0] === "show" || named[0] === "get-url";
  return sub === "config" && gitConfigReadsOnly(args, named);
}

/** What the git command at `at` changes for a later publish, or null when it
 *  is not git or changes nothing a publish reads. */
export function gitRepoChange(words: string[], at: number): GitRepoChange | null {
  const bin = normalizeBin(words[at]?.replace(/^.*[\\/]/, "").toLowerCase().replace(/\.exe$/, "") ?? "");
  if (bin !== "git") return null;
  const { sub: i, dirArg } = gitInvocation(words, at);
  const sub = words[i];
  if (sub === undefined || GIT_CHANGES_NOTHING.has(sub) || isHelp(words, i + 1) || gitReadsOnly(sub, words.slice(i + 1))) return null;
  return {
    command: `git ${sub}`,
    commits: !GIT_CHANGES_FILES.has(sub),
    files: !GIT_CHANGES_COMMITS.has(sub),
    ...(dirArg === undefined ? {} : { dirArg }),
  };
}

// A package.json script with one of these names ships something: `npm run
// deploy`, `pnpm run release:prod`, `yarn publish:docs`.
const SHIPPING_SCRIPT = /^(deploy|release|publish)(?:[:-].*)?$/;

// Options whose value is the next word, per package manager: `-w` names a
// workspace to npm and is an on/off option to pnpm.
const REGISTRY_FLAGS = ["--registry", "--tag", "--access", "--otp"];
const PACKAGE_MANAGERS: Readonly<Record<string, { valueFlags: ReadonlySet<string>; dirFlags: readonly string[] }>> = {
  npm: { valueFlags: new Set([...REGISTRY_FLAGS, "--prefix", "-C", "-w", "--workspace", "--userconfig", "--cache", "--loglevel"]), dirFlags: ["--prefix", "-C"] },
  pnpm: { valueFlags: new Set([...REGISTRY_FLAGS, "--filter", "-F", "--dir", "-C", "--publish-branch", "--loglevel", "--reporter"]), dirFlags: ["--dir", "-C"] },
  yarn: { valueFlags: new Set([...REGISTRY_FLAGS, "--cwd", "--new-version", "--modules-folder", "--cache-folder"]), dirFlags: ["--cwd"] },
  bun: { valueFlags: new Set([...REGISTRY_FLAGS, "--filter", "-F", "--cwd"]), dirFlags: ["--cwd"] },
};

function matchPackageManager(bin: string, words: string[], at: number): PublishMatch | null {
  const { valueFlags, dirFlags } = PACKAGE_MANAGERS[bin];
  const args = positionals(words, at + 1, valueFlags);
  const sub = args[0];
  if (!sub || isHelp(words, at + 1)) return null;
  // `yarn npm publish` (Berry) is the same publish one level down.
  const berry = bin === "yarn" && sub === "npm" && args[1] === "publish";
  const dirArg = flagValue(words, at + 1, ...dirFlags);
  if (sub === "publish" || berry) {
    // Yarn 1's `yarn publish` has no dry run: given one, it publishes.
    const previews = bin !== "yarn" || berry;
    if (previews && isSwitchedOn(words, at + 1, ["--dry-run"], valueFlags)) return null;
    return { kind: "package-publish", label: `${bin} publish`, dirArg };
  }
  const script = sub === "run" || sub === "run-script" ? args[1] : bin === "yarn" ? sub : undefined;
  if (script && SHIPPING_SCRIPT.test(script)) return { kind: "deploy", label: `${bin} run ${script}`, dirArg };
  return null;
}

interface SubcommandDeploy {
  bins: string[];
  sub: string[];
  kind: PublishKind;
  /** The on/off options that make this command ship nothing, from its own
   *  `--help`. Required: [] says it has none, so one written on it anyway does
   *  not hide a real publish. */
  preview: readonly string[];
}

/** `<bin> <sub...>` pairs that deploy. Matched on the leading positionals. */
export const SUBCOMMAND_DEPLOYS: readonly SubcommandDeploy[] = [
  { bins: ["netlify", "ntl"], sub: ["deploy"], kind: "deploy", preview: [] },
  { bins: ["supabase"], sub: ["functions", "deploy"], kind: "deploy", preview: [] },
  { bins: ["supabase"], sub: ["db", "push"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["wrangler"], sub: ["deploy"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["wrangler"], sub: ["publish"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["wrangler"], sub: ["pages", "deploy"], kind: "deploy", preview: [] },
  { bins: ["wrangler"], sub: ["pages", "publish"], kind: "deploy", preview: [] },
  { bins: ["wrangler"], sub: ["versions", "deploy"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["firebase"], sub: ["deploy"], kind: "deploy", preview: ["--dry-run"] },
  // Builds without releasing; with `--push` the image still leaves (below).
  { bins: ["fly", "flyctl"], sub: ["deploy"], kind: "deploy", preview: ["--build-only"] },
  { bins: ["eas"], sub: ["submit"], kind: "deploy", preview: [] },
  // An over-the-air update ships a JS bundle straight to installed apps.
  { bins: ["eas"], sub: ["update"], kind: "deploy", preview: [] },
  { bins: ["cargo"], sub: ["publish"], kind: "package-publish", preview: ["--dry-run", "-n"] },
  { bins: ["docker", "podman"], sub: ["push"], kind: "package-publish", preview: [] },
  { bins: ["docker", "podman"], sub: ["image", "push"], kind: "package-publish", preview: [] },
  { bins: ["gh"], sub: ["release", "create"], kind: "release", preview: [] },
  { bins: ["gh"], sub: ["pr", "merge"], kind: "release", preview: [] },
];

const SUPABASE_VALUE_FLAGS = new Set([
  "--project-ref", "--import-map", "--jobs", "-j", "--workdir", "--profile", "--output", "-o",
  "--dns-resolver", "--network-id", "--password", "-p", "--db-url",
]);
const WRANGLER_VALUE_FLAGS = new Set([
  "--config", "-c", "--cwd", "--env", "-e", "--env-file", "--profile",
  "--project-name", "--branch", "--commit-hash", "--commit-message",
]);
const DOCKER_VALUE_FLAGS = new Set(["--config", "-c", "--context", "-H", "--host", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey", "--builder"]);
const FLY_VALUE_FLAGS = new Set(["-a", "--app", "-c", "--config", "-t", "--access-token", "-e", "--env", "-i", "--image", "--strategy"]);

/** Options whose value is the next word, per CLI: the same letter differs
 *  between them (`-n` is notes to gh and a dry run to cargo). One missing here
 *  hides a publish written after it: `firebase -P live deploy`. */
const VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  netlify: new Set(["--site", "-s", "--auth", "--filter", "--config", "-c"]),
  ntl: new Set(["--site", "-s", "--auth", "--filter", "--config", "-c"]),
  supabase: SUPABASE_VALUE_FLAGS,
  wrangler: WRANGLER_VALUE_FLAGS,
  firebase: new Set(["--project", "-P", "--account", "--config", "-c", "--token", "--only", "--except", "--message", "-m"]),
  fly: FLY_VALUE_FLAGS,
  flyctl: FLY_VALUE_FLAGS,
  eas: new Set(["--platform", "-p", "--profile", "-e", "--branch", "--channel", "--message", "-m"]),
  cargo: new Set(["--color", "--config", "-C", "-Z", "--manifest-path", "--package", "-p", "--registry", "--index", "--token"]),
  docker: DOCKER_VALUE_FLAGS,
  podman: DOCKER_VALUE_FLAGS,
  gh: new Set([
    "--repo", "-R", "--body", "-b", "--body-file", "-F", "--subject", "-t", "--author-email", "-A", "--match-head-commit",
    "--title", "--notes", "-n", "--notes-file", "--target", "--discussion-category",
  ]),
};

function matchSubcommandTable(bin: string, words: string[], at: number): PublishMatch | null {
  const valueFlags = VALUE_FLAGS[bin];
  if (!valueFlags || isHelp(words, at + 1)) return null;
  const args = positionals(words, at + 1, valueFlags);
  // `cargo +nightly publish`: the toolchain comes before the subcommand.
  if (bin === "cargo" && args[0]?.startsWith("+")) args.shift();
  for (const row of SUBCOMMAND_DEPLOYS) {
    if (!row.bins.includes(bin)) continue;
    if (!row.sub.every((w, i) => args[i] === w)) continue;
    const sendsAnyway = row.bins.includes("fly") && isSwitchedOn(words, at + 1, ["--push"], valueFlags);
    if (!sendsAnyway && isSwitchedOn(words, at + 1, row.preview, valueFlags)) return null;
    const label = [bin, ...row.sub].join(" ");
    // gh pr merge <pr> / gh release create <tag>: the object it acts on.
    if (bin === "gh") {
      const target = args[row.sub.length];
      return { kind: row.kind, label, ...(target ? { explicitTarget: target } : {}) };
    }
    if (bin === "firebase") return { kind: row.kind, label, ...firebaseOnly(words, at + 1) };
    if (bin === "supabase") return { kind: row.kind, label, ...supabaseUploads(row.sub, words, at + 1) };
    if (bin === "wrangler") return { kind: row.kind, label, dirArg: flagValue(words, at + 1, "--cwd"), ...(row.sub[0] === "pages" ? pagesUpload(row.sub, words, at + 1) : {}) };
    return { kind: row.kind, label };
  }
  // `eas build --auto-submit` submits the build it makes to the stores.
  if (bin === "eas" && args[0] === "build" && hasFlag(words, at + 1, "--auto-submit", "--auto-submit-with-profile")) {
    return { kind: "deploy", label: "eas build --auto-submit" };
  }
  // `docker buildx build --push` pushes the image it builds.
  if ((bin === "docker" || bin === "podman") && args[0] === "buildx" && args[1] === "build" && hasFlag(words, at + 1, "--push")) {
    return { kind: "package-publish", label: `${bin} buildx build --push` };
  }
  return null;
}

/** `firebase deploy --only a,b`: the targets it names. Left out when the
 *  deploy reads another config file (`--config`), whose targets the review
 *  does not look up, so the whole working tree is reviewed. */
function firebaseOnly(words: string[], start: number): { uploads?: DeployUpload } {
  if (hasFlag(words, start, "--config", "-c")) return {};
  const only = flagValue(words, start, "--only")?.split(",").map((t) => t.trim()).filter(Boolean);
  return only?.length ? { uploads: { tool: "firebase", only } } : {};
}

/** `supabase functions deploy [names]` and `supabase db push`: what they upload
 *  (publish-review/supabase-deploy-scope.ts). Left out when a flag sends more than
 *  that: an import map, seed data, roles. */
function supabaseUploads(sub: readonly string[], words: string[], start: number): { uploads?: DeployUpload } {
  if (hasFlag(words, start, "--import-map", "--include-seed", "--include-roles")) return {};
  const workdir = flagValue(words, start, "--workdir");
  const where = workdir ? { workdir } : {};
  if (sub[0] === "db") return { uploads: { tool: "supabase", what: "migrations", ...where } };
  const names = positionals(words, start, SUPABASE_VALUE_FLAGS).slice(sub.length);
  return { uploads: { tool: "supabase", what: "functions", names, ...where } };
}

/** `wrangler pages deploy <directory>`: the folder it uploads
 *  (publish-review/pages-deploy-scope.ts). Two words where one folder belongs may
 *  be an option this table does not know and its value, so they name none. */
function pagesUpload(sub: readonly string[], words: string[], start: number): { uploads: DeployUpload } {
  const named = positionals(words, start, WRANGLER_VALUE_FLAGS).slice(sub.length);
  const certain = named.length === 1 && !hasFlag(words, start, "--directory", "--config", "-c");
  return { uploads: { tool: "wrangler", ...(certain ? { directory: named[0] } : {}) } };
}

/** Is the argv at `at` (the real command word) a publish? */
export function matchPublishArgv(words: string[], at: number): PublishMatch | null {
  const bin = normalizeBin(words[at]?.replace(/^.*[\\/]/, "").toLowerCase().replace(/\.exe$/, "") ?? "");
  if (bin === "git") return matchGit(words, at);
  if (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") return matchPackageManager(bin, words, at);
  if (bin === "vercel" || bin === "vc") return matchVercel(words, at);
  return matchSubcommandTable(bin, words, at);
}

// Package runners put the real command one word later: `npx vercel deploy`,
// `pnpm dlx wrangler deploy`, `npm exec -- netlify deploy`, `bunx eas submit`.
const RUNNER_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--call"]);

/** Index of the command a package runner will run, or `at` when `words[at]`
 *  is not a runner. */
export function unwrapPackageRunner(words: string[], at: number): number {
  const bin = normalizeBin((words[at] ?? "").replace(/^.*[\\/]/, "").toLowerCase().replace(/\.exe$/, ""));
  let i: number;
  if (bin === "npx" || bin === "bunx" || bin === "pnpx") i = at + 1;
  else if ((bin === "pnpm" || bin === "yarn") && (words[at + 1] === "dlx" || words[at + 1] === "exec")) i = at + 2;
  else if (bin === "npm" && words[at + 1] === "exec") i = at + 2;
  else if (bin === "bun" && words[at + 1] === "x") i = at + 2;
  else return at;
  while (i < words.length && words[i].startsWith("-")) {
    if (words[i] === "--") { i++; break; }
    i += RUNNER_VALUE_FLAGS.has(words[i]) ? 2 : 1;
  }
  return i < words.length ? i : at;
}

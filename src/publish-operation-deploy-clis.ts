/**
 * Which commands of the deploy tools publish (Netlify, Supabase, Wrangler,
 * Firebase, Fly, EAS), and of the other tools whose publish is a subcommand
 * (cargo, docker, gh). The shell walk is publish-operation.ts; git, the package
 * managers and the dispatch are publish-operation-table.ts.
 *
 * A deploy tool's command is one of three: here, and reviewed; known to ship no
 * new code (publish-known-commands.ts); or neither, and then the user is asked. It
 * used to pass unseen: `wrangler pages deployment create`, another name of `pages
 * deploy`, deployed with no review (2027-01-01). Cargo, docker and gh are not asked
 * about that way: anyone adds commands to them, and most are no deploy.
 */
import { flagValue, hasFlag, isHelp, isSwitchedOn, positionals } from "./publish-operation-argv.js";
import { listsItsCommands, shipsNothing } from "./publish-known-commands.js";
import type { DeployUpload, PublishKind, PublishMatch } from "./publish-operation-table.js";

interface SubcommandDeploy {
  bins: string[];
  sub: string[];
  kind: PublishKind;
  /** The on/off options that make this command ship nothing, from its own
   *  `--help`. Required: [] says it has none, so one written on it anyway does
   *  not hide a real publish. */
  preview: readonly string[];
  /** It publishes only with one of these: without them it stays on this machine. */
  onlyWith?: readonly string[];
}

/** `<bin> <sub...>` pairs that deploy. Matched on the leading positionals. What
 *  ships no new code (a rollback, a promote, a setting) is not one. */
export const SUBCOMMAND_DEPLOYS: readonly SubcommandDeploy[] = [
  { bins: ["netlify", "ntl"], sub: ["deploy"], kind: "deploy", preview: [] },
  { bins: ["supabase"], sub: ["functions", "deploy"], kind: "deploy", preview: [] },
  { bins: ["supabase"], sub: ["db", "push"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["supabase"], sub: ["db", "reset"], kind: "deploy", preview: [], onlyWith: ["--linked", "--db-url"] },
  { bins: ["supabase"], sub: ["migration", "up"], kind: "deploy", preview: [], onlyWith: ["--linked", "--db-url"] },
  { bins: ["supabase"], sub: ["config", "push"], kind: "deploy", preview: [] },
  { bins: ["supabase"], sub: ["experimental", "compute", "push"], kind: "deploy", preview: [] },
  { bins: ["wrangler"], sub: ["deploy"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["wrangler"], sub: ["publish"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["wrangler"], sub: ["pages", "deploy"], kind: "deploy", preview: [] },
  { bins: ["wrangler"], sub: ["pages", "publish"], kind: "deploy", preview: [] },
  { bins: ["wrangler"], sub: ["pages", "deployment", "create"], kind: "deploy", preview: [] },
  { bins: ["wrangler"], sub: ["pages", "project", "upload"], kind: "deploy", preview: [] },
  { bins: ["wrangler"], sub: ["versions", "deploy"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["wrangler"], sub: ["versions", "upload"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["wrangler"], sub: ["preview"], kind: "deploy", preview: [] },
  { bins: ["wrangler"], sub: ["d1", "migrations", "apply"], kind: "deploy", preview: [], onlyWith: ["--remote"] },
  { bins: ["wrangler"], sub: ["containers", "push"], kind: "package-publish", preview: [] },
  { bins: ["wrangler"], sub: ["containers", "build"], kind: "package-publish", preview: [], onlyWith: ["--push", "-p"] },
  { bins: ["wrangler"], sub: ["cloudchamber", "push"], kind: "package-publish", preview: [] },
  { bins: ["wrangler"], sub: ["cloudchamber", "build"], kind: "package-publish", preview: [], onlyWith: ["--push", "-p"] },
  { bins: ["firebase"], sub: ["deploy"], kind: "deploy", preview: ["--dry-run"] },
  { bins: ["firebase"], sub: ["hosting:channel:deploy"], kind: "deploy", preview: [] },
  { bins: ["firebase"], sub: ["apphosting:rollouts:create"], kind: "deploy", preview: [] },
  { bins: ["firebase"], sub: ["appdistribution:distribute"], kind: "deploy", preview: [] },
  { bins: ["firebase"], sub: ["dataconnect:sql:migrate"], kind: "deploy", preview: [] },
  { bins: ["firebase"], sub: ["database:rules:stage"], kind: "deploy", preview: [] },
  { bins: ["firebase"], sub: ["ext:dev:upload"], kind: "package-publish", preview: [] },
  // Builds without releasing; with `--push` the image still leaves (below).
  { bins: ["fly", "flyctl"], sub: ["deploy"], kind: "deploy", preview: ["--build-only"] },
  { bins: ["fly", "flyctl"], sub: ["launch"], kind: "deploy", preview: ["--no-deploy", "--build-only"] },
  { bins: ["fly", "flyctl"], sub: ["deployments", "create"], kind: "deploy", preview: [] },
  // Given no image, these two build the folder's Dockerfile.
  { bins: ["fly", "flyctl"], sub: ["machine", "run"], kind: "deploy", preview: [] },
  { bins: ["fly", "flyctl"], sub: ["machine", "create"], kind: "deploy", preview: [] },
  { bins: ["fly", "flyctl"], sub: ["machine", "update"], kind: "deploy", preview: [], onlyWith: ["--dockerfile", "--build-depot", "--build-nixpacks", "--buildkit", "--file-local"] },
  { bins: ["eas"], sub: ["submit"], kind: "deploy", preview: [] },
  // An over-the-air update ships a JS bundle straight to installed apps.
  { bins: ["eas"], sub: ["update"], kind: "deploy", preview: [] },
  { bins: ["eas"], sub: ["deploy"], kind: "deploy", preview: [] },
  { bins: ["eas"], sub: ["worker:deploy"], kind: "deploy", preview: [] },
  { bins: ["eas"], sub: ["build:submit"], kind: "deploy", preview: [] },
  // A local build, behind a link anyone who has it can open.
  { bins: ["eas"], sub: ["upload"], kind: "deploy", preview: [] },
  // The text and pictures of the store pages.
  { bins: ["eas"], sub: ["metadata:push"], kind: "deploy", preview: [] },
  // Uploads the project for a workflow file, which may deploy it.
  { bins: ["eas"], sub: ["workflow:run"], kind: "deploy", preview: [] },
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

/** Other names a tool has for its command groups. */
const GROUP_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  fly: { m: "machine", machines: "machine" },
  flyctl: { m: "machine", machines: "machine" },
  supabase: { migrations: "migration" },
};

export function matchDeployCli(bin: string, words: string[], at: number): PublishMatch | null {
  const valueFlags = VALUE_FLAGS[bin];
  if (!valueFlags || isHelp(words, at + 1)) return null;
  const args = positionals(words, at + 1, valueFlags);
  // `cargo +nightly publish`: the toolchain comes before the subcommand.
  if (bin === "cargo" && args[0]?.startsWith("+")) args.shift();
  if (args.length > 0) args[0] = GROUP_ALIASES[bin]?.[args[0]] ?? args[0];
  for (const row of SUBCOMMAND_DEPLOYS) {
    if (!row.bins.includes(bin)) continue;
    if (!row.sub.every((w, i) => args[i] === w)) continue;
    // `wrangler preview` deploys; `wrangler preview delete` is a command of its own.
    if (args.length > row.sub.length && shipsNothing(bin, args)) return null;
    const { onlyWith } = row;
    if (onlyWith && !isSwitchedOn(words, at + 1, onlyWith, new Set([...valueFlags].filter((f) => !onlyWith.includes(f))))) return null;
    const sendsAnyway = row.bins.includes("fly") && isSwitchedOn(words, at + 1, ["--push"], valueFlags);
    if (!sendsAnyway && isSwitchedOn(words, at + 1, row.preview, valueFlags)) return null;
    const label = [bin, ...row.sub].join(" ");
    // gh pr merge <pr> / gh release create <tag>: the object it acts on.
    if (bin === "gh") {
      const target = args[row.sub.length];
      return { kind: row.kind, label, ...(target ? { explicitTarget: target } : {}) };
    }
    if (bin === "firebase") return { kind: row.kind, label, ...(row.sub[0] === "deploy" ? firebaseOnly(words, at + 1) : {}) };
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
  return unknownCommandOf(bin, words, at, args);
}

/** A command of a deploy tool that is on neither list. A word after an option this
 *  table does not know may be that option's value, so both readings are looked up. */
function unknownCommandOf(bin: string, words: string[], at: number, args: string[]): PublishMatch | null {
  if (!listsItsCommands(bin) || args[0] === undefined || hasFlag(words, at + 1, "--version")) return null;
  const everyOptionTakesOne = new Set(words.slice(at + 1).filter((w) => w.startsWith("-")));
  const fewer = positionals(words, at + 1, everyOptionTakesOne);
  const shipping = SUBCOMMAND_DEPLOYS.filter((row) => row.bins.includes(bin)).map((row) => row.sub.join(" "));
  if (shipsNothing(bin, args, shipping) || (fewer.length > 0 && shipsNothing(bin, fewer, shipping))) return null;
  const command = [bin, ...args.slice(0, 3)].join(" ");
  return { kind: "deploy", label: command, unknownCommand: command, ...(bin === "wrangler" ? { dirArg: flagValue(words, at + 1, "--cwd") } : {}) };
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
  const what = sub.join(" ");
  if (what !== "db push" && what !== "functions deploy") return {};
  const workdir = flagValue(words, start, "--workdir");
  const where = workdir ? { workdir } : {};
  if (what === "db push") return { uploads: { tool: "supabase", what: "migrations", ...where } };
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

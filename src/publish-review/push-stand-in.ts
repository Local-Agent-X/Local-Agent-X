/**
 * What a push would do to a remote's refs, asked of git in the agent's own
 * repository without reaching the remote. Git alone knows how a push's
 * arguments, push.default, remote.*.push, --tags, --mirror and a lease come out,
 * so it is given a stand-in to push to, dry: a folder of the app's whose
 * `receive-pack` answers with the refs the real remote listed (push-dry-run.ts
 * fetched them) and takes nothing.
 *
 * This git has no sign-in and can open no connection (git-exec.ts); the one
 * transport allowed is the local one the stand-in is reached by. What runs at the
 * other end is the app's argument, and it knows the stand-ins by their full
 * paths: wherever the repository points the push meanwhile, nothing else answers.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { signedOutSettings, withoutLogin, type GitSetting } from "../git-env-config.js";
import { inAppGitFolder } from "../git-sign-in.js";
import { runGit, type GitResult } from "./git-exec.js";

export interface RemoteRef { sha: string; name: string }

/** The address the push names, and the refs the remote there holds. */
export interface StandIn { from: string; refs: readonly RemoteRef[] }

/** Most of the answer kept: a line for each ref, some 250,000 of them. */
const KEEP_BYTES = 32 * 1024 * 1024;

const shellQuoted = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;

/** Run by git as `<this> '<folder>'`: does nothing in a folder that is not a
 *  stand-in. In one it marks it as asked, answers, and reads to the end what git
 *  sends, so git never writes to a closed pipe. */
const receivePack = (paths: string[]): string =>
  `stand_in() { case "$1" in ${paths.map(shellQuoted).join("|") || "''"}) ;; *) exit 1 ;; esac; : > "$1/asked"; cat "$1/refs"; cat > /dev/null; }; stand_in`;

// What a push may ask of a server before git says what it would do. push-cert is
// for a push that will be signed: a dry one takes the offer and signs nothing.
const CAPABILITIES = "report-status delete-refs atomic push-options ofs-delta push-cert=review";

/** The list a server opens a push with, in git's packet lines. */
function advertised(refs: readonly RemoteRef[], objectFormat: string): string {
  const packet = (line: string): string => (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line;
  const none = { sha: "0".repeat(objectFormat === "sha256" ? 64 : 40), name: "capabilities^{}" };
  const lines = (refs.length > 0 ? refs : [none]).map(({ sha, name }, i) =>
    packet(`${sha} ${name}${i === 0 ? `\0${CAPABILITIES} object-format=${objectFormat}` : ""}\n`));
  return `${lines.join("")}0000`;
}

const quoted = (text: string): string => `"${text.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;

function settingLines({ key, value }: GitSetting): string {
  const first = key.indexOf("."), last = key.lastIndexOf(".");
  // A section's own name escapes only the quote and the backslash.
  const inner = first === last ? "" : ` "${key.slice(first + 1, last).replace(/["\\]/g, "\\$&")}"`;
  return `[${key.slice(0, first)}${inner}]\n\t${key.slice(last + 1)}${value === null ? "" : ` = ${quoted(value)}`}\n`;
}

/** The config file git reads in place of the user's, so that the repository's own
 *  still outranks it: their settings that bear on what a push sends, no login among
 *  them, and no rewrite rule (already followed in the address). */
export const standInConfig = (settings: readonly GitSetting[]): string =>
  signedOutSettings(settings).filter((s) => !/^(?:url|credential|http)\./i.test(s.key)).map(settingLines).join("");

// The agent's (already filtered) arguments come last, so git's rule that the last
// value wins cannot undo the dry run silently: passThroughArgs (push-dry-run.ts)
// drops what would. A negotiation would ask the stand-in for what it has not.
const standInArgv = (paths: string[], passed: string[]): string[] => [
  "-c", "credential.helper=", "-c", "push.negotiate=false",
  "push", "--dry-run", "--porcelain", "--no-verify", "--recurse-submodules=no", `--receive-pack=${receivePack(paths)}`, ...passed,
];

/**
 * Dry-run the push in `cwd` with each address replaced by its stand-in, on the
 * user's `settings`. `objectFormat` is the repository's, for a remote with no
 * refs. `asked` is the addresses git went to: of the remotes a push that names
 * none could mean, the one it means. `strayed` is set when git had an answer from
 * anywhere else.
 */
export function pushToStandIns(
  cwd: string, passed: string[], standIns: readonly StandIn[], settings: readonly GitSetting[], objectFormat = "sha1",
): Promise<{ result: GitResult; asked: string[]; strayed: boolean }> {
  return inAppGitFolder(async (folder) => {
    const places = standIns.map(({ from, refs }, i) => ({ from, refs, path: join(folder, `remote-${i}`).replace(/\\/g, "/") }));
    await Promise.all(places.map(async ({ refs, path }) => {
      await mkdir(path);
      await writeFile(join(path, "refs"), advertised(refs, refs.length === 0 ? objectFormat : refs[0].sha.length === 64 ? "sha256" : "sha1"), { mode: 0o600 });
    }));
    const config = join(folder, "settings");
    // A rule as long as the address outranks any shorter one. One whose address
    // holds a login goes by the environment alone; the others stand in the file
    // too, where they are read before any the repository has.
    const rules = places.flatMap(({ from, path }) => [...new Set([from, withoutLogin(from)])]
      .flatMap((value) => ["insteadof", "pushinsteadof"].map((kind) => ({ key: `url.${path}.${kind}`, value }))));
    await writeFile(config, rules.filter(({ value }) => value === withoutLogin(value)).map(settingLines).join("") + standInConfig(settings), { encoding: "utf-8", mode: 0o600 });
    const result = await runGit(cwd, standInArgv(places.map(({ path }) => path), passed), {
      settings: rules, keepBytes: KEEP_BYTES, env: { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" },
    });
    const answered = [...result.stdout.matchAll(/^To (.*?)\r?$/gm)].map(([, place]) => place);
    return { result, strayed: answered.some((place) => !places.some(({ path }) => path === place)), asked: places.filter(({ path }) => existsSync(join(path, "asked"))).map(({ from }) => from) };
  });
}

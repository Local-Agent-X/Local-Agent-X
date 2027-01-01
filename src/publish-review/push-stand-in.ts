/**
 * What a push would do to a remote's refs, asked of git in the agent's own
 * repository without reaching the remote. Git alone knows how a push's
 * arguments, push.default, remote.*.push, --tags, --mirror and a lease come out,
 * so it is given a stand-in to push to, dry: a folder of the app's whose
 * `receive-pack` answers with the refs the real remote listed (push-dry-run.ts
 * fetched them) and takes nothing.
 *
 * This git has no sign-in and can open no connection (git-exec.ts); the one
 * transport allowed is the local one the stand-in is reached by.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inAppGitFolder, onlyTheseSettings, type GitSetting } from "../git-sign-in.js";
import { runGit, type GitResult } from "./git-exec.js";

export interface RemoteRef { sha: string; name: string }

/** The address the push names, and the refs the remote there holds. */
export interface StandIn { from: string; refs: readonly RemoteRef[] }

// Run by git as `<this> '<folder>'`: marks the folder as asked, answers, and
// reads to the end what git sends, so git never writes to a closed pipe.
const RECEIVE_PACK = 'stand_in() { : > "$1/asked"; cat "$1/refs"; cat > /dev/null; }; stand_in';

// What a push may ask of a server before git says what it would do. A signed
// push is left out: nothing here could say whether the remote takes one.
const CAPABILITIES = "report-status delete-refs atomic push-options ofs-delta";

/** The list a server opens a push with, in git's packet lines. */
function advertised(refs: readonly RemoteRef[], objectFormat: string): string {
  const packet = (line: string): string => (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line;
  const none = { sha: "0".repeat(objectFormat === "sha256" ? 64 : 40), name: "capabilities^{}" };
  const lines = (refs.length > 0 ? refs : [none]).map(({ sha, name }, i) =>
    packet(`${sha} ${name}${i === 0 ? `\0${CAPABILITIES} object-format=${objectFormat}` : ""}\n`));
  return `${lines.join("")}0000`;
}

/** The dry run's argv, against a stand-in. The agent's (already filtered)
 *  arguments come last, so git's rule that the last value wins cannot undo it
 *  silently: passThroughArgs (push-dry-run.ts) drops what would. */
const standInArgv = (passed: string[]): string[] =>
  ["-c", "credential.helper=", "push", "--dry-run", "--porcelain", "--no-verify", "--recurse-submodules=no", `--receive-pack=${RECEIVE_PACK}`, ...passed];

/**
 * Dry-run the push in `cwd` with each address replaced by its stand-in, on the
 * user's `settings`. `asked` is the addresses git went to: of the remotes a push
 * that names none could mean, the one it means. `strayed` is set when git
 * answered from anywhere else: the repository changed since it was checked.
 */
export function pushToStandIns(cwd: string, passed: string[], standIns: readonly StandIn[], settings: readonly GitSetting[]): Promise<{ result: GitResult; asked: string[]; strayed: boolean }> {
  return inAppGitFolder(async (folder) => {
    const local = await runGit(cwd, ["rev-parse", "--show-object-format"]);
    const places = standIns.map(({ from, refs }, i) => ({ from, refs, path: join(folder, `remote-${i}`).replace(/\\/g, "/") }));
    for (const { refs, path } of places) {
      await mkdir(path);
      const format = refs.length > 0 ? (refs[0].sha.length === 64 ? "sha256" : "sha1") : local.stdout.trim() || "sha1";
      await writeFile(join(path, "refs"), advertised(refs, format));
    }
    // A rule as long as the address outranks any shorter one, and the first read
    // wins a tie, so these come first and the user's own (already followed in
    // the address) are left out, with the settings that sign in.
    const rules = places.flatMap(({ from, path }) => ["insteadof", "pushinsteadof"].map((kind) => ({ key: `url.${path}.${kind}`, value: from })));
    const env = await onlyTheseSettings(folder, [...rules, ...settings.filter((s) => !/^(?:url|credential|http)\./.test(s.key))]);
    const result = await runGit(cwd, standInArgv(passed), { env: { ...env, GIT_ALLOW_PROTOCOL: "file" } });
    const answered = [...result.stdout.matchAll(/^To (.*?)\r?$/gm)].map(([, place]) => place);
    return { result, strayed: answered.some((place) => !places.some(({ path }) => path === place)), asked: places.filter(({ path }) => existsSync(join(path, "asked"))).map(({ from }) => from) };
  });
}

/**
 * The folder a `wrangler pages deploy <directory>` uploads, when that folder is
 * all it uploads.
 *
 * A deploy is reviewed as every unpushed commit plus every uncommitted change
 * (change-set.ts). One changed email on a static site put 21 commits and 111
 * files of the repository around it in front of the reviewer, and every finding
 * that stopped the deploy was in a file it did not send (2027-01-01).
 *
 * What the command sends, from Cloudflare's docs and wrangler's own source
 * (packages/wrangler/src/pages/deploy.ts, api/pages/deploy.ts, pages/validate.ts,
 * read 2027-01-01):
 *   - every file of the folder but those NEVER_SENT names, whether git ignores it
 *     or not, and through a symbolic link;
 *   - `functions/` of the directory it RUNS in, and a `_worker.js` in the folder,
 *     both bundled with whatever they import, from anywhere;
 *   - the settings of a wrangler config, looked for in every folder above too, or
 *     of the one `.wrangler/deploy/config.json` points at;
 *   - the last commit's hash, branch and message, as the deployment's label.
 * An AI agent's first deploy of a new project goes to Workers instead; with none
 * of the above present that sends this same folder.
 *
 * Never a smaller scope than the files uploaded: where one of these may add a file
 * git would not show under the folder, the answer is why, and the whole tree is
 * reviewed.
 */
import { existsSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { PublishOperation } from "../publish-operation.js";
import { ignoredUnder } from "./git-queries.js";

const CONFIG_FILES = ["wrangler.json", "wrangler.jsonc", "wrangler.toml", join(".wrangler", "deploy", "config.json")];
/** Cloudflare takes 20,000 files on its free plan; past that nothing is read one by one. */
const MAX_ENTRIES = 20_000;

/** Is this path, relative to the uploaded folder, one wrangler leaves out? */
const neverSent = (path: string): boolean => /(?:^|\/)(?:node_modules|\.DS_Store)(?:\/|$)|^\.wrangler(?:\/|$)/.test(path);

/** The first wrangler config in `dir` or a folder above it. */
function configAbove(dir: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    for (const name of CONFIG_FILES) if (existsSync(join(at, name))) return join(at, name);
    if (dirname(at) === at) return null;
  }
}

/** What in the folder git cannot show the content of, or null. */
async function hiddenFromGit(folder: string): Promise<string | null> {
  const queue = [""];
  let entries = 0;
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    for (const entry of await readdir(join(folder, at), { withFileTypes: true })) {
      const path = at ? `${at}/${entry.name}` : entry.name;
      if (neverSent(path)) continue;
      if (++entries > MAX_ENTRIES) return `it holds more than ${MAX_ENTRIES} files`;
      if (entry.name === ".git") return `${at || "it"} is a git repository of its own`;
      if (entry.isSymbolicLink()) return `${path} in it is a link, and what it leads to is uploaded`;
      if (entry.isDirectory()) queue.push(path);
    }
  }
  return null;
}

/** The folder as the one repository-relative path to review, or why it is not enough. */
export async function pagesDeployScope(op: Pick<PublishOperation, "cwd" | "ranBefore">, repoRoot: string, directory: string | undefined): Promise<{ paths: string[] } | { why: string }> {
  if (!directory) return { why: "the command names no single folder" };
  if (op.ranBefore) return { why: `the command runs ${op.ranBefore} first, which may write the files that are uploaded` };
  const named = resolve(op.cwd, directory);
  if (!(await stat(named).catch(() => null))?.isDirectory()) return { why: `${directory} is not a folder that is there now` };
  if (existsSync(join(op.cwd, "functions"))) return { why: "the functions folder beside it is bundled with everything it imports" };
  if (existsSync(join(named, "_worker.js"))) return { why: "its _worker.js is bundled with everything it imports" };
  const config = configAbove(op.cwd);
  if (config) return { why: `${config} has settings for the deploy too` };

  const folder = await realpath(named);
  const path = relative(await realpath(repoRoot), folder).replace(/\\/g, "/");
  if (path === "") return { why: "it is the whole repository" };
  if (path === ".." || path.startsWith("../") || isAbsolute(path)) return { why: "it is outside the repository" };
  const hidden = await hiddenFromGit(folder);
  if (hidden) return { why: hidden };
  const ignored = await ignoredUnder(repoRoot, path);
  if (!ignored) return { why: "git could not say what it ignores there" };
  const unseen = ignored.find((p) => !neverSent(relative(path, p).replace(/\\/g, "/")));
  if (unseen) return { why: `git ignores ${unseen}, which is uploaded with no change to show for it` };
  return { paths: [path] };
}

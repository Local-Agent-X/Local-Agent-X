/**
 * A build reviewer leaves the code it reviews as it found it.
 *
 * The chunk skeptic and the finish breakers run the project's own tests from
 * its root, so their shell is not fenced (security/layer/worktree-fence.ts
 * filesOnly): only their file tools are kept to the probe folder. A reviewer's
 * `npm install`, `git checkout` or script could then change the chunk it
 * reviews, and that change would land in the chunk's commit as the worker's
 * work (worker parity audit, gap 17).
 *
 * Which programs write is not knowable from a command line, so the reviewer
 * is not fenced by guessing: the tree is recorded before it runs (every file
 * git would see, tracked or new, ignored ones aside) and put back after it.
 * What it changed is restored, what it deleted comes back, and what it added
 * is removed; the probe folder is its own and is left alone. Its changes stay
 * readable in git's object store by the tree id the log names.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessGit } from "../git-helpers.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("auto-build.reviewer-leaves-tree");

/** Files go in and come back byte for byte: no line-ending conversion. */
const RAW = ["-c", "core.autocrlf=false"];

/** The tree id of every file git would see under `dir`, outside `ownFolder`,
 *  written through an index of its own so the project's index is untouched. */
async function treeOf(dir: string, ownFolder: string): Promise<string | null> {
  const scratch = mkdtempSync(join(tmpdir(), "lax-review-tree-"));
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  try {
    const added = await harnessGit([...RAW, "add", "-A", "--", ".", `:(exclude)${ownFolder}`], { cwd: dir, env, timeoutMs: 180_000 });
    if (added.exitCode !== 0) return null;
    const tree = await harnessGit(["write-tree"], { cwd: dir, env });
    return tree.exitCode === 0 ? tree.stdout.trim() : null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Run a reviewer over `dir`, then put back whatever it changed outside its
 *  own folder. A tree git cannot read is left as it is, and said so. */
export async function leavingReviewedTreeAsFound<T>(dir: string, ownFolder: string, review: () => Promise<T>): Promise<{ value: T; putBack: string[] }> {
  const before = await treeOf(dir, ownFolder);
  const value = await review();
  if (!before) {
    logger.warn(`[review] ${dir} could not be recorded before the review, so what the reviewer changed there was not checked`);
    return { value, putBack: [] };
  }
  const after = await treeOf(dir, ownFolder);
  if (!after || after === before) return { value, putBack: [] };
  const diff = await harnessGit(["diff-tree", "-r", "--name-status", "-z", "--no-renames", before, after], { cwd: dir });
  if (diff.exitCode !== 0) return { value, putBack: [] };
  const fields = diff.stdout.split("\0").filter(Boolean);
  const restore: string[] = [];
  const remove: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) (fields[i] === "A" ? remove : restore).push(fields[i + 1]!);
  if (restore.length) await harnessGit([...RAW, "restore", `--source=${before}`, "--worktree", "--", ...restore], { cwd: dir });
  for (const file of remove) rmSync(join(dir, file), { force: true });
  const putBack = [...restore, ...remove];
  logger.warn(`[review] put back ${putBack.length} file(s) a reviewer changed in ${dir} (its tree: ${after}): ${putBack.slice(0, 10).join(", ")}`);
  return { value, putBack };
}

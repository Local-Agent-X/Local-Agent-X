/**
 * One worktree change at a time per repository.
 *
 * Creating, merging and removing a worktree each run several git commands
 * against the same repository: cut a branch, add a worktree, merge the base in,
 * fast-forward or `update-ref` the base, delete the branch. While git ran
 * synchronously the event loop made each of these atomic by accident. Run
 * asynchronously (so the server keeps answering while git works), two of them
 * could interleave: two merges into one base each compute their result from
 * the same old tip and the second `update-ref` drops the first one's work, and
 * two `git branch` / `worktree add` at once fail on git's own lock files. So
 * the changes to one repository wait their turn here; different repositories
 * still run side by side.
 */
import { resolve } from "node:path";

const tails = new Map<string, Promise<unknown>>();

function repoKey(repoRoot: string): string {
  const abs = resolve(repoRoot).replace(/\\/g, "/");
  return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
}

/** Run `change` once every earlier change to `repoRoot` has finished, failed or not. */
export function oneGitChangeAtATime<T>(repoRoot: string, change: () => Promise<T>): Promise<T> {
  const key = repoKey(repoRoot);
  const run = (tails.get(key) ?? Promise.resolve()).then(change, change);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(key, tail);
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}

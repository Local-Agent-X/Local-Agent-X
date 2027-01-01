/**
 * Where a publish sent the code, and what is there now, from git's own records.
 * Read after a publish ran, to say whether an earlier finding's fix went out
 * (tool-execution/publish-follow-ups-settle.ts). Nothing here goes on what a command
 * printed or on the exit code of a call that ran other commands too.
 */
import { runGit } from "./git-exec.js";
import { commitOf, currentBranch } from "./git-queries.js";
import type { ChangeSetPart, PublishPlace } from "./change-set-types.js";

/** A pushed branch, by the local ref that records what the remote holds. */
const BRANCH_RECORD = "refs/remotes/";

export const isBranchPlace = (place: PublishPlace): boolean => place.id.startsWith(BRANCH_RECORD);

/** The checked-out commit when no tracked file differs from it: only then is what
 *  a reviewer read on disk what that commit holds. null otherwise. */
export async function commitOnDisk(root: string): Promise<string | null> {
  const clean = await runGit(root, ["diff", "--no-ext-diff", "--no-textconv", "--quiet", "HEAD", "--"]);
  return clean.code === 0 ? commitOf(root, "HEAD") : null;
}

/** Does `commit` hold the file? */
export async function commitHolds(root: string, commit: string, path: string): Promise<boolean> {
  return (await runGit(root, ["cat-file", "-e", `${commit}:${path}`])).code === 0;
}

export async function descendsFrom(root: string, commit: string, ancestor: string): Promise<boolean> {
  return (await runGit(root, ["merge-base", "--is-ancestor", ancestor, commit])).code === 0;
}

/** The commit a pushed branch is at on the remote: git moves this record when the
 *  remote accepts a push, and at no other step of one. null when it has no record. */
export const tipOf = (root: string, place: PublishPlace): Promise<string | null> => commitOf(root, place.id);

async function branchRecords(part: ChangeSetPart): Promise<string[]> {
  if (part.refs) {
    if (!part.remote) return [];
    return part.refs.filter((r) => r.status !== "deleted" && r.status !== "rejected" && r.remoteRef.startsWith("refs/heads/"))
      .map((r) => `${BRANCH_RECORD}${part.remote}/${r.remoteRef.slice("refs/heads/".length)}`);
  }
  // A commit and its push in one call: the push sent the checked-out branch.
  const branch = await currentBranch(part.repoRoot);
  if (!branch) return [];
  const upstream = await runGit(part.repoRoot, ["rev-parse", "--symbolic-full-name", `${branch}@{push}`]);
  const ref = upstream.stdout.trim();
  return upstream.code === 0 && ref.startsWith(BRANCH_RECORD) ? [ref] : [];
}

/** The branches a push part went to that git has a record of. */
export async function branchPlaces(part: ChangeSetPart): Promise<PublishPlace[]> {
  if (part.kind !== "git-push") return [];
  const places = (await branchRecords(part)).map((id) => ({ id, label: id.slice(BRANCH_RECORD.length) }));
  const known = await Promise.all(places.map((place) => tipOf(part.repoRoot, place)));
  return places.filter((_, i) => known[i] !== null);
}

/** The places a deploy or package publish went to. */
export function deployPlaces(part: ChangeSetPart): PublishPlace[] {
  const label = part.runsIn ? `${part.label} in ${part.runsIn}` : part.label;
  return (part.destinations ?? []).map(({ id }) => ({ id, label }));
}

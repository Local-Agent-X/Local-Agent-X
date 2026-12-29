/**
 * Which files a checkout changed, by their real names: the one reader of git's
 * changed-file lists for every gate that decides on them (the self-edit review
 * hold and dependency gate, autopilot's round check, the shell-claim look and
 * the work check-in).
 *
 * Each list is read NUL-separated and never trimmed. In git's line form a name
 * with a space, a quote or a non-ASCII letter comes back quoted and escaped, and
 * the first line of a status opens with a blank that a trimmed read loses along
 * with the first letter of the path; either way a protected file reads as some
 * other one. Renames are never folded: a moved file is its old name, gone, and
 * its new name, added, so moving a file out of a folder changes that folder.
 *
 * The checkout's config and attributes are the agent's to write, so no read here
 * starts an fsmonitor hook, an external diff driver or a textconv filter.
 *
 * Owns: listing. Does not own what a list means to a gate (worktree-state.ts
 * says which files are protected or are dependency manifests).
 */
import { composeGitArgs, execGit } from "../git-safety.js";

export interface UncommittedFile {
  /** Git's two status letters: the index's, then the work tree's ("??" untracked). */
  status: string;
  /** Relative to the repository root, forward slashes. */
  path: string;
}

/** A list past this rejects: a gate must never decide on part of one. */
const MAX_LIST_BYTES = 16 * 1024 * 1024;
const DIFF = ["diff", "--no-ext-diff", "--no-textconv"];

/** A git list command's NUL-separated fields. Rejects when git cannot answer. */
async function listFrom(checkout: string, args: string[], timeoutMs = 30_000): Promise<string[]> {
  const out = await execGit(composeGitArgs(["-c", "core.fsmonitor=false", ...args]), {
    cwd: checkout, timeout: timeoutMs, maxBuffer: MAX_LIST_BYTES,
  });
  return out.split("\0").filter((field) => field !== "");
}

/** Every file `checkout` holds changed, staged or not, and every untracked one. */
export async function uncommittedFiles(checkout: string, timeoutMs?: number): Promise<UncommittedFile[]> {
  const entries = await listFrom(checkout, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"], timeoutMs);
  return entries.map((entry) => ({ status: entry.slice(0, 2), path: entry.slice(3) }));
}

/** Every file that differs across `range` (`a...b`, `a..b`), or between one commit and the work tree (untracked files aside). */
export function committedFiles(checkout: string, range: string): Promise<string[]> {
  return listFrom(checkout, [...DIFF, "--name-only", "-z", "--no-renames", range, "--"]);
}

/**
 * Where each file moved since HEAD came from: new name → the name HEAD holds.
 * Git pairs them by content, whichever way the move was made (`git mv`, a plain
 * move, or one after the other), so everything is staged first.
 */
export async function movedSinceHead(checkout: string): Promise<Map<string, string>> {
  await execGit(composeGitArgs(["-c", "core.fsmonitor=false", "add", "-A"]), { cwd: checkout });
  const fields = await listFrom(checkout, [...DIFF, "--cached", "--find-renames", "--diff-filter=R", "--name-status", "-z", "HEAD", "--"]);
  const from = new Map<string, string>();
  for (let i = 0; i + 2 < fields.length; i += 3) from.set(fields[i + 2]!, fields[i + 1]!);
  return from;
}

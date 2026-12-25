/**
 * A fingerprint of a work tree's changed set, for the loop's work check-in
 * (canonical-loop/work-check-in.ts): git's porcelain status — tracked changes
 * and every untracked file — plus each listed file's size and mtime, so
 * rewriting a file with new bytes counts as a change and re-saving the same
 * bytes does not. Null when the root is not a git repository, or git cannot
 * answer in time; the loop then falls back to its dry-checkpoint rule.
 *
 * Lives here, with the other git runners over sub-agent worktrees, because the
 * loop itself spawns nothing (canonical-loop-11-boundary-audit): the server
 * hands this function to the loop at boot.
 */
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { uncommittedFiles, type UncommittedFile } from "./changed-files.js";

/** Asynchronous, so a slow status (seconds on a busy machine) never holds the
 *  server's event loop. */
export async function workTreeFingerprint(root: string): Promise<string | null> {
  let files: UncommittedFile[];
  try {
    files = await uncommittedFiles(root, 10_000);
  } catch {
    return null;
  }
  const hash = createHash("sha1");
  for (const { status, path } of files) {
    hash.update(`${status} ${path}\0`);
    try {
      const st = await stat(join(root, path));
      hash.update(`${st.size}:${st.mtimeMs}\0`);
    } catch { /* deleted or moved away: its status already carries that */ }
  }
  return hash.digest("hex");
}

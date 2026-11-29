/**
 * A reviewer's probe folder that outlived its run.
 *
 * A skeptic writes its probe tests into a folder at the root of the tree it
 * reviews and the engine deletes the folder when the skeptic finishes. A
 * review that never finishes (LAX closed while it ran) leaves the folder
 * behind, and the old test for "is this ours to delete" was "was it absent
 * when we started": the leftover then read as the project's own and was kept
 * for good. The next worker's `npm run check` linted it, 6,107 errors in files
 * no one had written for the project, and the worker rewrote the project's
 * lint scope to get past them (Shop Helper, 2026-11-28).
 *
 * Whose folder it is has one honest answer: the project's when the project's
 * history tracks a file in it, the engine's otherwise.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { composeGitArgs, execGitSync } from "../../git-safety.js";

/** Git tracks a file under `folder` (relative to `projectDir`). Unknown (no
 *  repository, git failed) reads as tracked: nothing is deleted on a guess. */
function projectTracks(projectDir: string, folder: string): boolean {
  try {
    return execGitSync(composeGitArgs(["ls-files", "--", folder]), { cwd: projectDir, encoding: "utf-8", windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] }).trim().length > 0;
  } catch {
    return true;
  }
}

/**
 * Remove a probe folder an earlier run left behind. True when the folder is
 * the engine's to use and delete (it is gone now, whether or not one was
 * there); false when it is the project's own and was left as found.
 */
export function clearLeftoverProbes(projectDir: string, folder: string): boolean {
  const path = join(projectDir, folder);
  if (!existsSync(path)) return true;
  if (projectTracks(projectDir, folder)) return false;
  rmSync(path, { recursive: true, force: true });
  return true;
}

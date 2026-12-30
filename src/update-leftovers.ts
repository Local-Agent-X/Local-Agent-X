/**
 * The files an update must take away: ones an earlier version put in the
 * install and the new version no longer has.
 *
 * Copying the new tree over the install never noticed them, so a source file
 * deleted upstream stayed on every downloaded install for good. The next
 * rebuild in place then compiled it against imports that were gone and failed
 * at every launch, and a bundled skill that had been removed stayed active.
 *
 * What counts as left over is a fact the update carries, never a guess from
 * what is on disk: the install folder can be the Electron user-data folder and
 * holds workspace/, the user's own files. Two sources:
 *
 *  - REMOVED_FILES_LIST, written into every published update from the
 *    repository's history (scripts/build-rolling-source.mjs): each path the
 *    history once held and this version does not, with the git blob ids it had.
 *    A file goes only when its path is listed AND its bytes are one of those
 *    versions, so a file the user wrote or changed stays. The list covers the
 *    whole history, not one step, so it needs no record of what was installed
 *    before and also clears what earlier updates left. An update published
 *    without the list removes nothing from the source tree.
 *  - The build output folders. They hold only what a build writes, and the
 *    git route replaces them whole (update-git-land.ts); a file in one that
 *    the update's own build did not write is from an older build.
 *
 * Never touched, whatever a list says: node_modules, the top-level workspace,
 * and anything that is a link or sits behind one.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, rm } from "node:fs/promises";
import { join, normalize } from "node:path";

import { createLogger } from "./logger.js";
import { isUpdatePath, updateFiles } from "./update-changed-paths.js";
import { forEachFile } from "./update-file-pool.js";
import { pathChainChecker, safeRelative } from "./update-rollback-state.js";

const logger = createLogger("ota-update");

/** At the root of a published update; the publisher writes this name. */
export const REMOVED_FILES_LIST = ".lax-removed-files.json";

/** Build output folders, each with the entry file that says the update built it. */
const BUILD_OUTPUTS = [
  { dir: "dist", entry: "index.js" },
  { dir: join("desktop", "dist"), entry: "main.js" },
];

const fold = (path: string): string => path.toLocaleLowerCase("en-US");

function gitBlobId(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** The update's list as [path, blob ids], or nothing when it carries no usable one. */
async function removedFiles(extractDir: string): Promise<[string, string[]][]> {
  const path = join(extractDir, REMOVED_FILES_LIST);
  if (!existsSync(path)) return [];
  try {
    const { files } = JSON.parse(await readFile(path, "utf-8")) as { files: Record<string, string[]> };
    const listed = Object.entries(files);
    if (!listed.every(([, ids]) => Array.isArray(ids))) throw new Error("a file has no version list");
    return listed;
  } catch (error) {
    // Leftovers are worth less than the update: install it, remove nothing.
    logger.warn(`[ota] the update's list of removed files is unusable: ${(error as Error).message}`);
    return [];
  }
}

/** True when `path` is a regular file holding one of the versions in `ids`. */
async function holdsVersion(path: string, ids: string[]): Promise<boolean> {
  try { return (await lstat(path)).isFile() && ids.includes(gitBlobId(await readFile(path))); }
  catch { return false; } // not there, or unreadable: nothing we can say we shipped
}

/** The install's files, relative to it, that landing `extractDir` must remove. */
export async function leftoverPaths(extractDir: string, installDir: string): Promise<string[]> {
  // Folded: on a case-insensitive disk, src/Foo.ts replacing src/foo.ts is one file.
  const taken = new Set((await updateFiles(extractDir)).map(fold));
  const reachable = pathChainChecker(installDir);
  const removable = (path: string): boolean =>
    !taken.has(fold(path)) && safeRelative(path) && isUpdatePath(path) && reachable(path);

  const leftovers: string[] = [];
  await forEachFile(await removedFiles(extractDir), async ([listed, ids]) => {
    const path = normalize(listed);
    if (!removable(path) || !await holdsVersion(join(installDir, path), ids) || taken.has(fold(path))) return;
    taken.add(fold(path));
    leftovers.push(path);
  });
  for (const { dir, entry } of BUILD_OUTPUTS) {
    if (!existsSync(join(extractDir, dir, entry)) || !reachable(dir) || !existsSync(join(installDir, dir))) continue;
    leftovers.push(...(await updateFiles(installDir, dir)).filter(removable));
  }
  return leftovers;
}

/**
 * Removes `paths` (from leftoverPaths) from the install; the caller's rollback
 * transaction holds their backups. One that cannot be removed (held open on
 * Windows) stays and does not cost the user the update: the next one lists it
 * again.
 */
export async function removeLeftoverPaths(installDir: string, paths: string[]): Promise<void> {
  await forEachFile(paths, async (path) => {
    try { await rm(join(installDir, path), { force: true }); }
    catch (error) { logger.warn(`[ota] could not remove ${path}, which this version no longer has: ${(error as Error).message}`); }
  });
}

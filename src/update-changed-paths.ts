/**
 * Which files an update actually changes, and copying only those.
 *
 * An update used to back up and overwrite every file of the new tree (27,293
 * on a desktop install), changed or not: each one hashed, copied to the
 * rollback folder with an fsync, then overwritten. Landing took minutes behind
 * a progress bar parked at 94%, which invited a quit, and undoing an
 * interrupted one took as long again. A file whose bytes the install already
 * holds needs neither a backup nor a copy: the rollback transaction covers
 * exactly the files this list names.
 *
 * Never part of an update: node_modules (dependencies are installed, not
 * copied), links, and the top-level workspace (user data).
 */
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { forEachFile } from "./update-file-pool.js";

function isUpdateArtifact(name: string, isLink: boolean, topLevel: boolean): boolean {
  return name !== "node_modules" && !isLink && !(topLevel && name === "workspace");
}

async function sha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

/** True unless `installed` is a regular file with the same bytes as `incoming`. */
async function differs(incoming: string, installed: string): Promise<boolean> {
  let info;
  try { info = await lstat(installed); } catch { return true; }
  if (!info.isFile()) return true;
  if (info.size !== (await lstat(incoming)).size) return true;
  return await sha256(incoming) !== await sha256(installed);
}

/** False for a relative path an update never touches, whatever names it. */
export function isUpdatePath(path: string): boolean {
  return path.split(/[\\/]/).every((part, depth) => isUpdateArtifact(part.toLowerCase(), false, depth === 0));
}

/** The files under `root` (or its folder `from`) an update may touch, relative to `root`. */
export async function updateFiles(root: string, from = ""): Promise<string[]> {
  const files: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
      if (!isUpdateArtifact(entry.name, entry.isSymbolicLink(), !rel)) continue;
      const childRel = rel ? join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) await walk(childRel);
      else files.push(childRel);
    }
  };
  await walk(from);
  return files;
}

/** The extract's files, relative to it, whose bytes differ from the install's
 *  (or that the install lacks). */
export async function changedUpdatePaths(extractDir: string, installDir: string): Promise<string[]> {
  const files = await updateFiles(extractDir);
  const changed = new Array<boolean>(files.length);
  await forEachFile(files, async (rel, index) => {
    changed[index] = await differs(join(extractDir, rel), join(installDir, rel));
  });
  return files.filter((_, index) => changed[index]);
}

/** Copies `paths` (from changedUpdatePaths) from the extract over the install. */
export async function copyUpdatePaths(
  extractDir: string, installDir: string, paths: string[], onProgress: (done: number, total: number) => void = () => {},
): Promise<void> {
  onProgress(0, paths.length);
  let done = 0;
  await forEachFile(paths, async (rel) => {
    const destination = join(installDir, rel);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(extractDir, rel), destination);
    onProgress(++done, paths.length);
  });
}

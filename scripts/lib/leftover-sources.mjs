/**
 * The source files a downloaded install still holds that its version removed.
 *
 * The updater that installs a version is the previous one's, so an install can
 * carry files its own version deleted until the update after (updaters from
 * before src/update-leftovers.ts never removed any). The compile takes every
 * file under src/, and one leftover importing something that is gone failed
 * every rebuild. The compile leaves them out; removing them is the updater's
 * job, inside the transaction that can undo the update.
 *
 * Judged as src/update-leftovers.ts does: the path is on the update's list and
 * the bytes are a version we shipped there, so a file the user changed counts
 * as theirs. A git checkout has no list and compiles everything.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REMOVED_FILES_LIST } from "../build-rolling-source.mjs";

export function leftoverSources(root) {
  const list = join(root, REMOVED_FILES_LIST);
  if (!existsSync(list)) return [];
  const { files } = JSON.parse(readFileSync(list, "utf-8"));
  return Object.entries(files).filter(([path, ids]) => {
    if (!/^src\/.*\.ts$/.test(path) || !existsSync(join(root, path))) return false;
    const bytes = readFileSync(join(root, path));
    return ids.includes(createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"));
  }).map(([path]) => path);
}

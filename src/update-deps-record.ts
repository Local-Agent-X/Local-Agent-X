// The server's side of the record that a live package folder still owes an
// npm install (src/desktop-contract/deps-install-pending.ts): written around
// the update's installs (update-live-deps.ts) and by an update that is undone
// after one, read at boot (update-boot-recovery.ts).

import { join } from "node:path";
import { pendingDepsInstall, recordDepsInstallPending } from "./desktop-contract/deps-install-pending.js";
import { createLogger } from "./logger.js";

const logger = createLogger("update-pipeline");

/** Puts `installDir`'s node_modules on record as not matching its lockfile.
 *  Also for an update undone after its install succeeded: the old files are
 *  back, the new packages are still there. */
export function noteLiveDepsBehind(installDir: string, why: string): void {
  try { recordDepsInstallPending(installDir, why); }
  catch (e) { logger.warn(`[update] could not record the pending install of ${installDir}: ${(e as Error).message}`); }
}

/** The package folders of the install at `root` that still owe an install. */
export function liveDepsBehind(root: string): string[] {
  return [root, join(root, "desktop")].filter((dir) => pendingDepsInstall(dir) !== null);
}

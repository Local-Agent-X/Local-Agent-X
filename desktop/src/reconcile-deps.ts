/** The dependency installs of a launch (reconcile.ts decides the order). */

import { runStep } from "./reconcile-build";
import { clearDepsInstallPending, pendingDepsInstall } from "./contract/deps-install-pending.js";

/**
 * Installs what the committed lockfile names and never writes the lockfile.
 * A different npm major rewrites it on a plain install (npm 10 drops the
 * "libc" fields npm 11 records), and a git install whose tracked lockfile
 * changed refuses every update as "local changes" (2026-11-19).
 */
export const NPM_INSTALL_ARGS = ["install", "--no-save", "--no-audit", "--no-fund"];

const INSTALL_TIMEOUT_MS = 300_000;

export interface DepsState {
  /** The package folder. */
  dir: string;
  name: "root" | "desktop";
  /** node_modules is gone or gutted. */
  missing: boolean;
  /** The lockfile differs from the one last installed. */
  lockChanged: boolean;
}

export interface DepsOutcome {
  /** What ran, for the launch log. */
  step?: string;
  /** A failure this launch can go on from; the caller must show it. */
  warning?: string;
}

/**
 * Runs npm install for a package folder that needs one: its packages are
 * missing, its lockfile changed, or an update left its install to this launch.
 * The first two throw when npm fails, as code and packages are then known to
 * differ. One an update left has been running like that since, so its failure is a
 * warning, and it stays on record for the next launch.
 */
export async function reconcileDeps(deps: DepsState, onStatus?: (text: string) => void): Promise<DepsOutcome> {
  const { dir, name, missing, lockChanged } = deps;
  const leftOver = pendingDepsInstall(dir);
  if (!missing && !lockChanged && !leftOver) return {};
  const components = name === "root" ? "components" : "desktop components";
  onStatus?.(`${missing ? "Restoring" : "Updating"} ${components}…`);
  try {
    await runStep("npm", NPM_INSTALL_ARGS, dir, INSTALL_TIMEOUT_MS);
  } catch (e) {
    if (missing || lockChanged) throw e;
    return {
      warning: `The last update still has ${components} to install, and installing them failed: ${(e as Error).message}. ` +
        `Will retry on next launch. If this persists, restart the computer or update again.`,
    };
  }
  if (leftOver) clearDepsInstallPending(dir);
  const why = missing ? " (deps were missing)" : lockChanged ? "" : " (left over from an update)";
  return { step: `${name} npm install${why}` };
}

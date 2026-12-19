import { resolve } from "node:path";
import { git } from "../../agency/worktree-core.js";
import { normalizeAppBuildProjectDir } from "../workflow-state.js";

/**
 * What two builds must not share: the git repository a project is in, or the
 * project folder when it is not in one. Builds in one repository commit on
 * its one checked-out branch through its one index, and name their chunk
 * branches `autobuild/c<N>` in it, so a second build there lands on, and
 * reads as landed, the first one's work. Spelled the same however the path
 * is written (slashes, case on Windows, a trailing separator).
 */
export function buildScopeOf(projectDir: string): string {
  let root = projectDir;
  try { root = git(["rev-parse", "--show-toplevel"], projectDir) || projectDir; } catch { /* not a repository */ }
  return normalizeAppBuildProjectDir(resolve(root));
}

interface LiveBuild { opId: string; projectDir: string; scope: string }

/** The live build `projectDir` may not run beside: one on the same folder,
 *  however spelled, or on another folder of the same git repository. */
export function buildBeside<T extends LiveBuild>(live: Iterable<T>, projectDir: string): T | undefined {
  const scope = buildScopeOf(projectDir);
  for (const b of live) if (b.scope === scope) return b;
  return undefined;
}

/** The live build of this very folder, however spelled. */
export function buildOfFolder<T extends LiveBuild>(live: Iterable<T>, projectDir: string): T | undefined {
  const folder = normalizeAppBuildProjectDir(resolve(projectDir));
  for (const b of live) if (normalizeAppBuildProjectDir(resolve(b.projectDir)) === folder) return b;
  return undefined;
}

/** Why a build of `projectDir` cannot start beside `existing`. */
export function refusalBeside(existing: LiveBuild, projectDir: string): string {
  const where = buildOfFolder([existing], projectDir)
    ? `An orchestration is already running for ${projectDir} (op ${existing.opId}). `
    : `An orchestration is already running for ${existing.projectDir} (op ${existing.opId}), in the same git repository as ${projectDir}: two builds in one repository commit on top of each other. `;
  return `${where}Abort it or wait for it to halt before starting another.`;
}

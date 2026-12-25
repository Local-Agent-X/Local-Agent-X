import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import { createLogger } from "../logger.js";
import { workspacePath } from "../config.js";
import { SKIP_DIRS } from "./constants.js";
import { ABORT_THRESHOLD } from "./mass-delete-guard.js";

const logger = createLogger("sync.tombstones");

// ── Tombstones — explicit deletion intent across machines ──
//
// The bug we replaced: comparing local-vs-remote can't distinguish
// "deleted on remote" from "never existed on remote." Both look like
// "missing from remote." That meant any app present on machine A but
// never on machine B would get deleted from A as soon as B pushed, then
// propagated to all machines on pull.
//
// The fix: every machine maintains a snapshot of which workspace/apps
// existed at its last push (~/.lax/sync-state/last-pushed-apps.json).
// On the next push, anything in last-snapshot but missing now = "I
// intentionally deleted this since last push" → write a tombstone file
// into sync-repo/.tombstones/<name>.json. Tombstones are git-tracked so
// they propagate to all machines via the existing sync-repo git push/pull.
// On pull, every tombstone in remote → ensure local doesn't have that app,
// unless it was built again here after the deletion.
// Local-only apps (never in last-snapshot, never tombstoned) survive.
//
// First-run safety: if the snapshot doesn't exist yet, we initialize it
// with the current set of apps and write zero tombstones — so a brand
// new machine doesn't retroactively tombstone every app the user has.

// The same mechanism carries deletions in the library folders
// (constants.ts TOMBSTONED_BRAIN_DIRS: brands/<slug>/, skins/<slug>/): one
// folder per item, mirrored additively, so a delete needs a tombstone to
// reach the other machines.
export interface TombstonePaths {
  snapshotFile: string;
  tombstonesDir: string;
  /** The local folder whose subfolders are the tombstoned items. */
  appsDir: string;
  /** Where those items are mirrored in the sync repo, pruned on delete. */
  syncItemsDir: string;
}

export function tombstonePaths(dataDir: string, syncDir: string): TombstonePaths {
  return {
    snapshotFile: join(dataDir, "sync-state", "last-pushed-apps.json"),
    tombstonesDir: join(syncDir, ".tombstones"),
    appsDir: workspacePath("apps"),
    syncItemsDir: join(syncDir, "workspace", "apps"),
  };
}

/** A library folder (brands, skins): data-dir <dir>/<slug>/, mirrored at sync-repo/<dir>/. */
export function libraryTombstonePaths(dataDir: string, syncDir: string, dir: string): TombstonePaths {
  return {
    snapshotFile: join(dataDir, "sync-state", `last-pushed-${dir}.json`),
    tombstonesDir: join(syncDir, ".tombstones", dir),
    appsDir: join(dataDir, dir),
    syncItemsDir: join(syncDir, dir),
  };
}

/** Top-level subdirectories of workspace/apps — these are the units we tombstone. */
function listWorkspaceApps(appsDir: string): string[] {
  if (!existsSync(appsDir)) return [];
  return readdirSync(appsDir).filter(e => {
    try { return statSync(join(appsDir, e)).isDirectory(); } catch { return false; }
  });
}

/** The items with a tombstone in the sync repo. */
export function tombstonedItems(paths: TombstonePaths): Set<string> {
  if (!existsSync(paths.tombstonesDir)) return new Set();
  return new Set(readdirSync(paths.tombstonesDir).filter(f => f.endsWith(".json")).map(f => f.slice(0, -5)));
}

/** When the item was deleted, or NaN for a tombstone that does not say. */
function deletedAtMs(paths: TombstonePaths, name: string): number {
  try {
    return Date.parse((JSON.parse(readFileSync(join(paths.tombstonesDir, `${name}.json`), "utf-8")) as { deletedAt: string }).deletedAt);
  } catch {
    return NaN;
  }
}

/** Something in the folder was written, or the folder itself was put here
 *  (built again, restored from the trash), after `since`. Trees the sync never
 *  carries (SKIP_DIRS) do not count: a dependency install is not the user's work. */
function touchedAfter(dir: string, since: number): boolean {
  const own = lstatSync(dir);
  if (Math.max(own.mtimeMs, own.ctimeMs) > since) return true;
  const walk = (at: string): boolean => readdirSync(at, { withFileTypes: true }).some((entry) => {
    if (entry.isDirectory()) return !SKIP_DIRS.has(entry.name) && walk(join(at, entry.name));
    return entry.isFile() && lstatSync(join(at, entry.name)).mtimeMs > since;
  });
  return walk(dir);
}

/** The item is here because it was made again since its deletion, not because
 *  the deletion has not reached this machine yet. The tombstone alone cannot
 *  tell the two apart, and taking the first for the second deleted the app the
 *  user had just rebuilt. */
function madeAgain(paths: TombstonePaths, name: string): boolean {
  const dir = join(paths.appsDir, name);
  try { return existsSync(dir) && touchedAfter(dir, deletedAtMs(paths, name)); } catch { return true; }
}

/** What this machine had at its last push, or null before the first one. */
function lastPushed(paths: TombstonePaths): string[] | null {
  if (!existsSync(paths.snapshotFile)) return null;
  try { return JSON.parse(readFileSync(paths.snapshotFile, "utf-8")) as string[]; } catch { return []; }
}

/** Items gone since the last push that nothing says were deleted: a delete made
 *  in the app leaves its tombstone at once (tombstoneEagerly). */
function goneWithoutTombstone(paths: TombstonePaths): string[] {
  const here = new Set(listWorkspaceApps(paths.appsDir));
  const deleted = tombstonedItems(paths);
  return (lastPushed(paths) ?? []).filter(name => !here.has(name) && !deleted.has(name));
}

/** The missing items to read as lost, not deleted: their whole folder is gone,
 *  or as many went at once as the push guard refuses. Inferring deletions from
 *  them would write the very tombstones that guard takes as permission, so an
 *  emptied workspace deleted every app on every computer. */
export function lostItems(paths: TombstonePaths): string[] {
  const gone = goneWithoutTombstone(paths);
  return gone.length >= ABORT_THRESHOLD || !existsSync(paths.appsDir) ? gone : [];
}

/**
 * Pre-push: detect apps deleted on this machine since the last push,
 * write tombstones for them into sync-repo/.tombstones/, update the
 * per-machine snapshot. Idempotent — re-running doesn't re-tombstone.
 *
 * Returns the missing apps it did NOT take for deletions (lostItems, or every
 * unexplained one when the caller says the workspace is lost). They stay in the
 * repo and leave the snapshot, so the next pull brings them back.
 *
 * Also handles two edge cases that bite without explicit care:
 *   1. Resurrection: an app deleted last cycle and recreated this cycle
 *      keeps getting deleted on every pull because the old tombstone
 *      lingers. We clear the stale tombstone before writing new ones.
 *   2. Sync-repo bloat: additive-only push leaves dead app trees in
 *      sync-repo/workspace/apps/ forever. We prune the tree of any app
 *      we just tombstoned in the same step.
 */
export function writeTombstonesForDeletedApps(paths: TombstonePaths, workspaceLost = false): string[] {
  const { snapshotFile, tombstonesDir, appsDir } = paths;
  const current = new Set(listWorkspaceApps(appsDir));
  const last = lastPushed(paths);
  if (last === null) {
    // First run on this machine — DO NOT tombstone everything not in snapshot.
    // Just initialize snapshot to current state. Future pushes will detect
    // real deletions vs. this baseline.
    mkdirSync(dirname(snapshotFile), { recursive: true });
    writeFileSync(snapshotFile, JSON.stringify([...current].sort(), null, 2));
    logger.info(`[sync] tombstone snapshot initialized (${current.size} apps baseline)`);
    return [];
  }

  // Resurrection: clear any tombstone for an app that was made again here.
  // Without this, the old tombstone keeps deleting the recreated app on
  // every pull anywhere in the fleet. A copy from before the deletion is not
  // that: this machine has yet to pull it, and clearing would undo the delete.
  const tombstoned = tombstonedItems(paths);
  for (const name of tombstoned) {
    if (!current.has(name) || !madeAgain(paths, name)) continue;
    try {
      unlinkSync(join(tombstonesDir, `${name}.json`));
      logger.info(`[sync] tombstone cleared — "${name}" exists again locally`);
    } catch (e) {
      logger.warn(`[sync] failed to clear tombstone for ${name}: ${(e as Error).message}`);
    }
  }

  const lost = new Set(workspaceLost ? goneWithoutTombstone(paths) : lostItems(paths));
  if (lost.size > 0) logger.warn(`[sync] ${lost.size} synced item(s) are missing from ${appsDir} and nothing here deleted them; keeping them in the sync repo: ${[...lost].slice(0, 5).join(", ")}`);
  const deletedSinceLast = last.filter(name => !current.has(name) && !lost.has(name));
  if (deletedSinceLast.length > 0) {
    for (const name of deletedSinceLast) {
      // One already there keeps its date: madeAgain measures from it.
      if (!tombstoned.has(name)) {
        writeTombstone(tombstonesDir, name);
        logger.info(`[sync] tombstone written for "${name}" (deleted on ${hostname()})`);
      }
      // Prune the dead app tree from sync-repo so it doesn't accumulate.
      // additiveOnly mirroring leaves these behind otherwise.
      const syncAppDir = join(paths.syncItemsDir, name);
      if (existsSync(syncAppDir)) {
        try { rmSync(syncAppDir, { recursive: true, force: true }); }
        catch (e) { logger.warn(`[sync] failed to prune sync-repo/${name}: ${(e as Error).message}`); }
      }
    }
  }
  // Update snapshot to current state
  writeFileSync(snapshotFile, JSON.stringify([...current].sort(), null, 2));
  return [...lost];
}

function writeTombstone(tombstonesDir: string, name: string): void {
  mkdirSync(tombstonesDir, { recursive: true });
  const tombstone = { name, deletedAt: new Date().toISOString(), deletedBy: hostname() };
  writeFileSync(join(tombstonesDir, `${name}.json`), JSON.stringify(tombstone, null, 2));
}

/**
 * Eager tombstone — called the moment a workspace app folder is
 * deleted via the API/UI, NOT at push time. Why: without this, the
 * sequence "user deletes folder → server restart before push → pull
 * from remote re-creates folder (remote still has it)" caused the
 * folder to reappear on next boot. Writing the tombstone here means
 * even a restart-before-push survives the round-trip: the next pull skips
 * the files of a tombstoned app.
 *
 * Idempotent. Writes only to the synced store (sync-repo/.tombstones).
 * The push-time diff in writeTombstonesForDeletedApps keeps this file as
 * it is. The snapshot file is left alone so push-time diff still
 * sees the name as "deleted since last push" and prunes the synced
 * workspace/apps/<name> tree (eager doesn't prune; only push does).
 */
export function tombstoneAppEagerly(syncDir: string, name: string): void {
  tombstoneEagerly(join(syncDir, ".tombstones"), name);
}

/** A library item (a brand, a skin) the user just removed: its tombstone
 *  now, when a sync repo exists; without one the push-time snapshot diff
 *  writes it on the next sync. */
export function tombstoneLibraryItemEagerly(dataDir: string, dir: string, slug: string): void {
  const syncDir = join(dataDir, "sync-repo");
  try { if (existsSync(syncDir)) tombstoneEagerly(join(syncDir, ".tombstones", dir), slug); }
  catch { /* the push-time snapshot diff writes it */ }
}

/** The eager tombstone for any tombstoned item kind, given its tombstone dir. */
export function tombstoneEagerly(tombstonesDir: string, name: string): void {
  writeTombstone(tombstonesDir, name);
  logger.info(`[sync] eager tombstone written for "${name}"`);
}

/**
 * On pull, before the repo's files are copied in: move every tombstoned app
 * this machine still has to the trash. One made again here since its deletion
 * stays, and this machine's next push clears its tombstone. Idempotent — apps
 * already absent locally are skipped.
 */
export async function applyTombstones(paths: TombstonePaths, trash: (path: string) => Promise<unknown>): Promise<void> {
  for (const name of tombstonedItems(paths)) {
    const localApp = join(paths.appsDir, name);
    if (!existsSync(localApp)) continue;
    if (madeAgain(paths, name)) {
      logger.info(`[sync] "${name}" was made again here after its deletion; keeping it`);
      continue;
    }
    logger.info(`[sync] tombstone — removing local "${name}"`);
    try { await trash(localApp); } catch (e) {
      logger.warn(`[sync] tombstone removal failed for ${name}: ${(e as Error).message}`);
    }
  }
}

/** What a pull must not copy in: any file of a tombstoned item. `rel` starts at
 *  the folder holding the items, "/"-separated. */
export function tombstonedItemSkip(paths: TombstonePaths): (rel: string) => boolean {
  const names = tombstonedItems(paths);
  return (rel) => names.has(rel.split("/", 1)[0]);
}

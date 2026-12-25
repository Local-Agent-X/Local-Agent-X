/**
 * Deletions of single files inside the workspace, across machines.
 *
 * The workspace mirror is additive both ways (mirror.ts), and tombstones.ts
 * carries a deletion only for a whole app. A file or folder deleted inside an
 * app stayed in the sync repo, and every startup pull copied it back, because
 * a file missing locally read as new from another machine: a build's lead
 * deleted `_spec-import` three times and it was back after each restart, the
 * last time as a folder the agent had not made, so deleting it raised an
 * irreversible-delete card in the middle of an autonomous build (Shop Helper,
 * 2026-11-29).
 *
 * Two records:
 *   - this machine's manifest (sync-state/synced-workspace-files.json): the
 *     workspace files it has had in sync. One on it that is missing locally
 *     was deleted here.
 *   - the repo's file tombstones (.tombstones/files.json): path → when and
 *     where it was deleted. They travel with the repo, so every machine
 *     learns of the deletion.
 *
 * Push: a manifest file missing locally gets a tombstone and leaves the
 * mirror. A tombstoned file present again, written after its deletion, is a
 * new file and clears the tombstone.
 * Pull: a tombstoned file is never copied in, nor one this machine deleted
 * and has not pushed yet. A local copy older than its tombstone goes to the
 * trash, never straight to deletion.
 *
 * Paths are relative to the workspace, with "/" separators.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

import { createLogger } from "../logger.js";
import { ABORT_THRESHOLD } from "./mass-delete-guard.js";
import { lostItems, tombstonedItems, type TombstonePaths } from "./tombstones.js";

const logger = createLogger("sync.file-tombstones");

/** A push that would delete more than this many files, and more than this
 *  share of what was in sync, writes none: a workspace that is unmounted or
 *  half-restored is not the user deleting their files. */
const MASS_DELETE_FILES = 100;
const MASS_DELETE_SHARE = 0.25;

/** A tombstone this old has reached every machine that still syncs. */
const TOMBSTONE_TTL_MS = 180 * 24 * 3_600_000;

export interface FileTombstone { deletedAt: string; deletedBy: string }
export type FileTombstones = Record<string, FileTombstone>;

export interface FileSyncPaths {
  /** The local workspace root. */
  workspace: string;
  /** The workspace's mirror in the sync repo. */
  mirror: string;
  manifestFile: string;
  tombstonesFile: string;
}

export function fileSyncPaths(dataDir: string, syncDir: string, workspace: string): FileSyncPaths {
  return {
    workspace,
    mirror: join(syncDir, "workspace"),
    manifestFile: join(dataDir, "sync-state", "synced-workspace-files.json"),
    tombstonesFile: join(syncDir, ".tombstones", "files.json"),
  };
}

function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(readFileSync(file, "utf-8")) as T; } catch { return fallback; }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

/** The manifest, or null before this machine's first sync with it. */
export function readSyncedFiles(paths: FileSyncPaths): Set<string> | null {
  if (!existsSync(paths.manifestFile)) return null;
  return new Set(readJson<string[]>(paths.manifestFile, []));
}

export function readFileTombstones(paths: FileSyncPaths): FileTombstones {
  return readJson<FileTombstones>(paths.tombstonesFile, {});
}

/** Every file in the mirror, relative to it. */
export async function mirroredFiles(mirror: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await readdir(dir)) {
      const path = join(dir, entry);
      const st = await lstat(path);
      const relPath = rel ? `${rel}/${entry}` : entry;
      if (st.isDirectory()) await walk(path, relPath);
      else if (st.isFile()) files.push(relPath);
    }
  };
  if (existsSync(mirror)) await walk(mirror, "");
  return files;
}

/** `apps/<name>` is deleted whole through tombstones.ts; its files are not
 *  tombstoned one by one. */
function insideDeletedApp(workspace: string, rel: string): boolean {
  const m = /^apps\/([^/]+)\//.exec(rel);
  return m !== null && !existsSync(join(workspace, "apps", m[1]));
}

function mtimeMs(path: string): number | null {
  try { return statSync(path).mtimeMs; } catch { return null; }
}

/** The ones of `rels` missing from the workspace. Checked without holding
 *  the event loop: a workspace holds tens of thousands of synced files. */
async function missingLocally(workspace: string, rels: Iterable<string>): Promise<Set<string>> {
  const missing = new Set<string>();
  for (const rel of rels) {
    if (!(await stat(join(workspace, rel)).then(() => true, () => false))) missing.add(rel);
  }
  return missing;
}

/**
 * Before the workspace is mirrored: tombstone the files this machine deleted
 * since it last synced, take them out of the mirror, and clear the tombstone
 * of a file written again since its deletion. Returns the paths tombstoned:
 * none when the workspace itself is lost (workspaceLooksLost).
 */
export async function recordFileDeletions(paths: FileSyncPaths, now = Date.now(), workspaceLost = false): Promise<string[]> {
  const tombstones = readFileTombstones(paths);
  let changed = false;
  for (const [rel, t] of Object.entries(tombstones)) {
    const local = mtimeMs(join(paths.workspace, rel));
    const recreated = local !== null && local > Date.parse(t.deletedAt);
    if (recreated || now - Date.parse(t.deletedAt) > TOMBSTONE_TTL_MS) { delete tombstones[rel]; changed = true; }
  }

  const manifest = readSyncedFiles(paths);
  const missing = manifest === null ? new Set<string>() : await missingLocally(paths.workspace, manifest);
  const deleted = [...missing].filter((rel) => !insideDeletedApp(paths.workspace, rel) && !tombstones[rel]);
  const mass = manifest !== null && deleted.length > MASS_DELETE_FILES && deleted.length > manifest.size * MASS_DELETE_SHARE;
  if (manifest !== null && deleted.length > 0 && (workspaceLost || mass)) {
    logger.warn(`[sync] ${deleted.length} of ${manifest.size} synced workspace files are missing here; not recording them as deleted. Check the workspace folder is the right one.`);
    if (changed) writeJson(paths.tombstonesFile, tombstones);
    return [];
  }
  const deletedAt = new Date(now).toISOString();
  for (const rel of deleted) {
    tombstones[rel] = { deletedAt, deletedBy: hostname() };
    rmSync(join(paths.mirror, rel), { force: true });
  }
  if (deleted.length > 0 || changed) writeJson(paths.tombstonesFile, tombstones);
  if (deleted.length > 0) logger.info(`[sync] ${deleted.length} deleted workspace file(s) recorded: ${deleted.slice(0, 5).join(", ")}`);
  return deleted;
}

/**
 * The workspace is not one the user has been deleting things from, but one that
 * went missing: emptied, unmounted, or pointed at another folder. Either more
 * apps went at once than a user deletes by hand (tombstones.ts lostItems), or
 * every synced file did. Neither push nor pull then reads what is missing as
 * deleted: the push keeps it in the repo and the pull brings it back.
 */
export function workspaceLooksLost(apps: TombstonePaths, files: FileSyncPaths): boolean {
  if (lostItems(apps).length > 0) return true;
  const deletedApps = tombstonedItems(apps);
  const deletedFiles = readFileTombstones(files);
  const expected = [...(readSyncedFiles(files) ?? [])].filter((rel) => {
    const app = /^apps\/([^/]+)\//.exec(rel)?.[1];
    return !Object.hasOwn(deletedFiles, rel) && (app === undefined || !deletedApps.has(app));
  });
  return expected.length >= ABORT_THRESHOLD && !expected.some((rel) => existsSync(join(files.workspace, rel)));
}

/** What a pull must not copy into the workspace: a tombstoned file, over a
 *  local copy or not, and one this machine deleted that its next push will
 *  tombstone. In a lost workspace nothing missing counts as deleted here. */
export function pullSkips(paths: FileSyncPaths, workspaceLost = false): (rel: string, localExists: boolean) => boolean {
  const tombstones = readFileTombstones(paths);
  const manifest = workspaceLost ? null : readSyncedFiles(paths);
  return (rel, localExists) => Object.hasOwn(tombstones, rel) || (!localExists && manifest !== null && manifest.has(rel));
}

/**
 * After a pull: a local file older than its tombstone was deleted on another
 * machine, and goes to the trash. One written since is the user's new file
 * and stays. Returns the paths moved.
 */
export async function applyFileTombstones(
  paths: FileSyncPaths, trash: (path: string) => Promise<unknown>,
): Promise<string[]> {
  const moved: string[] = [];
  for (const [rel, t] of Object.entries(readFileTombstones(paths))) {
    const path = join(paths.workspace, rel);
    const local = mtimeMs(path);
    if (local === null || local > Date.parse(t.deletedAt)) continue;
    await trash(path);
    moved.push(rel);
  }
  if (moved.length > 0) logger.info(`[sync] ${moved.length} workspace file(s) deleted on another machine moved to the trash: ${moved.slice(0, 5).join(", ")}`);
  return moved;
}

/**
 * The manifest after a sync step: the mirrored files this machine has.
 * After a pull it keeps what it already held, so a deletion made here and not
 * yet pushed stays on it for the push to find.
 */
export async function recordSyncedFiles(paths: FileSyncPaths, after: "push" | "pull"): Promise<void> {
  const mirrored = await mirroredFiles(paths.mirror);
  const missing = await missingLocally(paths.workspace, mirrored);
  const inSync = mirrored.filter((rel) => !missing.has(rel));
  const kept = after === "pull" ? [...(readSyncedFiles(paths) ?? [])] : [];
  writeJson(paths.manifestFile, [...new Set([...kept, ...inSync])].sort());
}

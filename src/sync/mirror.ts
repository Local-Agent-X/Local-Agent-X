import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";

import { createLogger } from "../logger.js";
import { MAX_FILE_SIZE, SKIP_DIRS, SYNC_EXTENSIONS } from "./constants.js";
import { isEngineStateEntry } from "../auto-build/engine-state-files.js";
import { warnFirstTime } from "./skip-notice.js";

const logger = createLogger("sync.mirror");

// Git for Windows refuses paths past ~260 chars ("Filename too long"), so any
// entry the mirror writes deeper than this would wedge every later git
// add/status in sync-repo. Skip-and-warn instead of copying a path git can
// never read back. 240 leaves headroom for .git/objects bookkeeping.
const MAX_DEST_PATH = 240;

/**
 * Mirror src → dest: copies files. When `additiveOnly` is true, dest entries
 * not in src are LEFT IN PLACE — caller is responsible for tombstone-driven
 * deletion. When false (legacy default), dest entries not in src are removed.
 *
 * The workspace push path (push() → mirrorDir(workspace, …)) MUST pass
 * additiveOnly=true. Otherwise A pushing its workspace deletes B's
 * machine-only apps from sync-repo, which then propagates to all machines
 * on next pull. That's the bug the tombstone system replaces.
 *
 * Async on purpose: the old synchronous readdirSync/readFileSync/writeFileSync
 * recursion walked the ENTIRE workspace on the event-loop thread inside every
 * push(). A heartbeat firing mid-turn stalled all HTTP/streaming for the
 * copy's duration (seconds on a large workspace). Using fs/promises yields the
 * loop between every stat/read/write, so requests are serviced during the copy.
 */
export async function mirrorDir(
  src: string, dest: string, additiveOnly = false, extensions: ReadonlySet<string> = SYNC_EXTENSIONS,
): Promise<void> {
  await mkdir(dest, { recursive: true });
  const srcEntries = new Set<string>();
  const tooLong: string[] = [];

  for (const entry of await readdir(src)) {
    const srcPath = join(src, entry);
    const destPath = join(dest, entry);
    // lstat, not stat: a symlink must never be followed. pnpm stores and
    // container-extracted trees carry links pointing back up the tree; a
    // followed loop materializes as endless real directories in dest.
    const st = await lstat(srcPath);
    if (st.isSymbolicLink() || isEngineStateEntry(entry, st.isDirectory())) continue;
    if (destPath.length > MAX_DEST_PATH) {
      tooLong.push(entry);
      continue;
    }
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(entry)) { srcEntries.add(entry); await mirrorDir(srcPath, destPath, additiveOnly, extensions); }
    } else if (st.isFile()) {
      const ext = extname(entry).toLowerCase();
      const isDoc = /^(PROJECT|CHANGELOG|TODO|README)\.md$/i.test(entry);
      if ((extensions.has(ext) || isDoc) && st.size <= MAX_FILE_SIZE) {
        srcEntries.add(entry);
        await writeFile(destPath, await readFile(srcPath));
      }
    }
  }
  if (tooLong.length > 0) {
    // Said once per folder, not once per file on every cycle (skip-notice.ts).
    const sample = tooLong.slice(0, 3).join(", ");
    warnFirstTime(logger, `too-long:${src}:${tooLong.length}`, `[sync] skipping ${tooLong.length} entr${tooLong.length === 1 ? "y" : "ies"} in ${src} (${sample}${tooLong.length > 3 ? ", …" : ""}): their synced paths exceed the git-safe limit of ${MAX_DEST_PATH} chars`);
  }
  if (!additiveOnly) {
    // Legacy destructive behavior — only safe for caller-controlled trees
    // where remote-state really IS authoritative. NOT safe for workspace.
    for (const entry of await readdir(dest)) {
      if (!srcEntries.has(entry)) {
        const p = join(dest, entry);
        if ((await stat(p)).isDirectory()) await rm(p, { recursive: true, force: true }); else await unlink(p);
      }
    }
  }
}

/**
 * The workspace root itself being a checkout of this engine. On 2026-07-22 a
 * coding session used one machine's agent workspace as its repo checkout; the
 * next day sync mirrored the checkout's src/, test/, public/ and the rest to
 * every machine (2,171 files of stale engine source under workspace/src for
 * two months, read by agents as if it were the engine). SKIP_DIRS already
 * keeps .git and .worktrees out, so history never replicated — but nothing
 * stopped the tree itself. A workspace that IS the engine is tooling state,
 * and the mirror never ingests tooling state; the fix is to move the
 * checkout out of the workspace, not to sync around it, so this refuses
 * loudly instead of skipping quietly.
 */
export function engineCheckoutMarker(dir: string): string | null {
  if (!existsSync(join(dir, ".git"))) return null;
  const pkg = join(dir, "package.json");
  if (!existsSync(pkg)) return null;
  try {
    const name = (JSON.parse(readFileSync(pkg, "utf-8")) as { name?: unknown }).name;
    return name === "local-agent-x" ? `${dir} is a git checkout of local-agent-x (.git + package.json)` : null;
  } catch {
    return null;
  }
}

/**
 * Drop mirrored entries the mirror no longer copies: trees under SKIP_DIRS
 * and the build engine's own state files (auto-build/engine-state-files.ts).
 *
 * The workspace push is additive (see mirrorDir), so excluding a name only
 * stops FUTURE copying — anything already mirrored stays forever: a skipped
 * tree keeps getting re-hashed by every `git add`, and a build's run record
 * kept coming back on every pull after the build had cleared it. Neither can
 * be produced by the walk above any more, so it is stale by definition rather
 * than a deletion the tombstone system owns.
 *
 * Returns the paths removed, for the caller to log.
 */
export async function pruneUnsyncedEntries(root: string): Promise<string[]> {
  const removed: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir)) {
      const path = join(dir, entry);
      const st = await lstat(path);
      if (isEngineStateEntry(entry, st.isDirectory()) || (st.isDirectory() && SKIP_DIRS.has(entry))) {
        await rm(path, { recursive: true, force: true });
        removed.push(relative(root, path));
      } else if (st.isDirectory()) {
        await walk(path);
      }
    }
  };
  if (existsSync(root)) await walk(root);
  return removed;
}

/**
 * Pull from sync → local.
 *
 * When `additiveOnly` is true, local entries missing from src are LEFT
 * ALONE — caller applies tombstones explicitly to drive deletions. When
 * false (legacy), missing-from-remote propagates as a local delete (the
 * old buggy behavior — see writeTombstonesForDeletedApps for the fix).
 *
 * Used additively for workspace pulls; legacy/destructive for older
 * pull paths that still rely on it (none currently — kept for safety).
 *
 * Async for the reason mirrorDir is. A pull visits every entry of the mirror
 * whether or not anything changed, and the server pulls as it starts: walked
 * synchronously, a mirror of 24,694 entries held the event loop for 6.6 s of
 * one start (2026-11-28), with nothing to copy.
 */
export async function pullDir(
  src: string, dest: string, additiveOnly = false,
  /** A file not to copy in, by its path below the first `src`, "/"-separated (file-tombstones.ts pullSkips). */
  skip?: (rel: string, localExists: boolean) => boolean, rel = "",
): Promise<void> {
  // A folder is made when a file is written into it: one whose every file is
  // skipped (a deleted folder's tombstoned files) must not come back empty.
  const remoteEntries = new Set<string>();
  for (const entry of await readdir(src)) {
    // Present-in-remote is recorded even for entries the guards below skip:
    // a skipped entry must read as "exists remotely, not copied", never as
    // "deleted remotely" (legacy destructive mode deletes on that signal).
    remoteEntries.add(entry);
    const srcPath = join(src, entry);
    const destPath = join(dest, entry);
    // Same guards as mirrorDir: never follow symlinks, never write past the
    // git-safe path limit, never import tooling state (a sync-repo poisoned
    // by a machine running pre-guard code must not propagate junk here), and
    // never write back a build's run record: the copy is from whenever it was
    // last pushed, and a pull that restored it re-opened a finished build.
    const st = await lstat(srcPath);
    if (st.isSymbolicLink() || isEngineStateEntry(entry, st.isDirectory())) continue;
    if (destPath.length > MAX_DEST_PATH) {
      warnFirstTime(logger, `too-long-pull:${srcPath}`, `[sync] skipping pull of ${srcPath}: dest path ${destPath.length} chars exceeds git-safe limit ${MAX_DEST_PATH}`);
      continue;
    }
    const entryRel = rel ? `${rel}/${entry}` : entry;
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(entry)) await pullDir(srcPath, destPath, additiveOnly, skip, entryRel);
    } else if (st.isFile()) {
      // No local copy reads as older than any mirror copy.
      const local = await lstat(destPath).catch(() => null);
      if (skip?.(entryRel, local !== null)) continue;
      if (!local || local.mtimeMs < st.mtimeMs) {
        await mkdir(dest, { recursive: true });
        await writeFile(destPath, await readFile(srcPath));
      }
    }
  }
  if (!additiveOnly && existsSync(dest)) {
    // Legacy: delete local entries removed from sync repo. NOT used for
    // workspace anymore (see applyTombstones).
    for (const entry of await readdir(dest)) {
      if (!remoteEntries.has(entry)) {
        const p = join(dest, entry);
        logger.info(`[sync] Deleting ${relative(resolve("workspace"), p)} (removed from remote)`);
        if ((await lstat(p)).isDirectory()) await rm(p, { recursive: true, force: true }); else await unlink(p);
      }
    }
  }
}

export function unionMerge(local: string, remote: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const line of local.split("\n").map(l => l.trim()).filter(Boolean)) {
    if (!seen.has(line)) { seen.add(line); merged.push(line); }
  }
  for (const line of remote.split("\n").map(l => l.trim()).filter(Boolean)) {
    if (!seen.has(line)) { seen.add(line); merged.push(line); }
  }
  return merged.join("\n") + "\n";
}

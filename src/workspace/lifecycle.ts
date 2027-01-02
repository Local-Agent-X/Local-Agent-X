import {
  existsSync,
  statSync,
  mkdirSync,
  realpathSync,
  lstatSync,
  readlinkSync,
  unlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  renameSync,
  cpSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";

const logger = createLogger("workspace.lifecycle");

// ── Workspace relocation + bridging ──
//
// The canonical home for "where does the agent workspace physically live, and
// how do we keep one source of truth as it moves." loadConfig() drives these at
// boot; the agent-facing path resolver (./paths.ts) consumes the result.

// Windows "Known Folder Move" redirects Documents into ...\OneDrive\Documents,
// and Electron's getPath("documents") faithfully returns that. A high-write
// agent workspace must NOT live under OneDrive: the sync client locks files
// mid-write, breaks our atomic config.json rename, and adds per-op latency.
// Map a OneDrive Documents path back to the real on-disk ~/Documents when that
// exists (a genuine relocation to another drive is left untouched).
// Pure transform: drop the "\OneDrive" segment sitting immediately before
// "\Documents", leaving the on-disk path. ...\OneDrive\Documents\X →
// ...\Documents\X. A path without that exact shape is returned unchanged.
// Exported for tests — the regex is the bug-prone part.
export function stripOneDriveDocuments(dir: string): string {
  if (!/[\\/]OneDrive[\\/]Documents([\\/]|$)/i.test(dir)) return dir;
  return dir.replace(/[\\/]OneDrive(?=[\\/]Documents)/i, "");
}

export function deOneDrive(dir: string): string {
  if (process.platform !== "win32") return dir;
  const stripped = stripOneDriveDocuments(dir);
  if (stripped === dir) return dir;
  // Only redirect if the real on-disk Documents actually exists, so a genuine
  // relocation to another drive is left untouched.
  if (!existsSync(join(homedir(), "Documents"))) return dir;
  return stripped;
}

// macOS analogue of the OneDrive guard. iCloud "Desktop & Documents Folders"
// sync (and third-party File Providers under ~/Library/CloudStorage) back the
// user's Documents with a sync engine that evicts idle files to dataless
// placeholders — a generated video then reads back as 0 bytes and renders as a
// blank player, and config.json's atomic rename can be locked mid-write. So the
// high-write agent workspace must stay on local-only disk. Unlike OneDrive KFM
// (a recognizable path segment), Apple firmlinks ~/Documents to the CloudDocs
// store WITHOUT changing the path string, so this is detected by identity
// (same device+inode as the canonical CloudDocs Documents), not by pattern.
const CLOUD_STORAGE_RE = /[\\/]Library[\\/](Mobile Documents[\\/]com~apple~CloudDocs|CloudStorage)[\\/]/i;

// Pure + exported for tests: is the path string itself under a known cloud
// provider mount? Catches third-party File Providers (Dropbox, Google Drive,
// OneDrive-for-Mac under ~/Library/CloudStorage) and an already-resolved iCloud
// path. The inode check below covers Apple's path-preserving Documents sync.
export function isCloudStoragePath(dir: string): boolean {
  return CLOUD_STORAGE_RE.test(dir);
}

// darwin-only: is `dir` backed by iCloud "Desktop & Documents" sync? The path
// string stays /Users/x/Documents, so compare device+inode against the
// canonical CloudDocs Documents directory. Returns false when that directory is
// absent (sync off) or on non-macOS.
export function isCloudSyncedDir(dir: string): boolean {
  if (process.platform !== "darwin") return false;
  if (isCloudStoragePath(dir)) return true;
  try {
    // Exact ids: a number `ino` can round two different folders to one.
    const target = statSync(dir, { bigint: true });
    const cloudDocs = statSync(
      join(homedir(), "Library", "Mobile Documents", "com~apple~CloudDocs", "Documents"),
      { bigint: true },
    );
    return target.dev === cloudDocs.dev && target.ino === cloudDocs.ino;
  } catch {
    return false; // CloudDocs Documents missing → Desktop & Documents sync is off
  }
}

// Local-only workspace home for cloud-synced Macs. ~/.lax is a home dotfolder
// the iCloud Documents feature never touches, and already holds config/memory/
// logs — so the workspace sits beside its own data, off the sync engine. This
// trades the Finder-discoverability of the ~/Documents default for correctness,
// the same call the Windows guard makes by leaving OneDrive.
export function localOnlyWorkspace(): string {
  return join(getLaxDir(), "workspace");
}

// Is `p` under a system temp root (/tmp, /private/tmp, /var/tmp, os.tmpdir())?
// Used to refuse migrating a real workspace into a throwaway location. Resolves
// symlinks so /tmp (→ /private/tmp on macOS) is caught. Exported for tests.
export function isEphemeralPath(p: string): boolean {
  // Collect BOTH the literal and symlink-resolved form of each temp root: a
  // non-existent target keeps its "/tmp/…" spelling (resolve), while an existing
  // one resolves to "/private/tmp/…" (realpath) on macOS — match either.
  const roots = new Set<string>();
  for (const r of [tmpdir(), "/tmp", "/private/tmp", "/var/tmp"]) {
    roots.add(resolve(r));
    try { roots.add(realpathSync(r)); } catch { /* root may not exist on this OS */ }
  }
  let rp: string;
  try { rp = realpathSync(p); } catch { rp = resolve(p); }
  for (const root of roots) {
    if (rp === root || rp.startsWith(root + sep)) return true;
  }
  return false;
}

// Ensure <cwd>/workspace and config.workspace are the SAME physical directory.
// They're only naturally equal in dev (workspace = "./workspace"); once the
// workspace is relocated (Documents), cwd-relative file tools and the
// config.workspace-based static server diverge. A directory junction (Windows)
// / symlink (POSIX) bridges them with zero per-tool path rewrites. Idempotent
// and non-destructive: a real cwd/workspace dir has its contents migrated into
// the target first, and is only removed once empty.
export function ensureWorkspaceLink(workspace: string, linkOverride?: string): void {
  const target = resolve(workspace);
  const link = resolve(linkOverride ?? "workspace");
  if (link === target) return; // dev default — already one directory
  // Already the same physical directory via a junction/symlink (in EITHER
  // direction — e.g. Documents\Local Agent X → repo\workspace)? Then there
  // is nothing to move or link.
  if (isOneDirectory(link, target)) return;
  // Guard: never point the workspace at a git checkout root. A server launched
  // with LAX_WORKSPACE aimed at a repo (soak/qualification runs do this from
  // the repo cwd) would otherwise migrate the user's ENTIRE real workspace
  // into the checkout and retarget the link at it — and the next normal boot
  // can't migrate back (the FROM-checkout guard below refuses, correctly),
  // stranding every app the server serves (2026-08-31 incident: apps page
  // empty, pins 404, workspace scattered through the repo root).
  if (existsSync(join(target, ".git"))) {
    logger.error(`[config] refusing to point workspace at ${target}: it is a git checkout, not a workspace — leaving the workspace link untouched`);
    return;
  }
  // Guard: never bridge a durable folder to an EPHEMERAL (temp) workspace. A
  // test or smoke run that points the workspace at a temp folder from a
  // checkout would otherwise create <checkout>/workspace as a link into temp —
  // a change to the checkout that outlives the run and dangles once temp is
  // cleaned. Agent paths resolve through config.workspace (./paths.ts), so a
  // run like that needs no link. Judged by where the link sits, not what it
  // resolves to: a checkout's link left pointing into temp is still the
  // checkout's.
  if (isEphemeralPath(target) && !isEphemeralPath(dirname(link))) {
    logger.debug(`[config] not linking ${link} to the temporary workspace ${target}`);
    return;
  }
  // Guard: never migrate or relink a real, populated workspace into an
  // EPHEMERAL (temp) target. A smoke/test run that points config.workspace at
  // /tmp would otherwise make the lifecycle treat the user's real workspace as a
  // disposable "previous workspace" and move-delete it (2026-06-10 incident: all
  // user apps lost to /tmp/lax-smoke, recovered only from ~/.lax snapshots).
  if (isEphemeralPath(target) && existsSync(link)) {
    const linkStat = lstatSync(link);
    const src = linkStat.isSymbolicLink() ? resolve(readlinkSync(link)) : link;
    if (existsSync(src) && !isEphemeralPath(src) && readdirSync(src).length > 0) {
      logger.warn(`[config] refusing to point workspace at ephemeral ${target}: would move-delete the real workspace ${src}. Smoke/test runs must use an isolated workspace, not the live one — leaving the workspace untouched.`);
      return;
    }
  }
  try {
    mkdirSync(target, { recursive: true });
    const st = existsSync(link) ? lstatSync(link) : null;
    if (st?.isSymbolicLink()) {
      const oldTarget = resolve(readlinkSync(link));
      if (oldTarget === target) return; // already linked correctly
      // The link points to a PREVIOUS workspace — the user changed the location
      // in Settings. Migrate its contents into the new target (non-destructive
      // merge) so the change doesn't strand existing apps/files, then relink.
      // Safe at boot: the prior app instance has exited, so nothing holds the
      // old workspace open (a live migration would fail on the locked folder).
      if (existsSync(oldTarget)) migrateWorkspace(oldTarget, target);
      unlinkSync(link); // points elsewhere — relink below
    } else if (st?.isDirectory()) {
      migrateWorkspace(link, target);
      if (readdirSync(link).length > 0) {
        logger.warn(`[config] ${link} still has files after migrate — leaving real dir, NOT junctioning (resolve manually)`);
        return;
      }
      rmSync(link, { recursive: true, force: true });
    } else if (st) {
      return; // a file named "workspace" — leave it, don't clobber
    }
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    logger.info(`[config] linked ${link} → ${target} (single workspace dir)`);
  } catch (e) {
    logger.warn(`[config] could not link workspace to ${target}: ${(e as Error).message}`);
  }
}

/** Do two paths, however spelled, reach the same folder on disk? Judged by the
 *  folder's own id, so a link, a junction and another letter case all count. */
function isOneDirectory(a: string, b: string): boolean {
  try {
    // Exact ids: a number `ino` can round two different folders to one.
    const x = statSync(a, { bigint: true }), y = statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false; // one of them is not there
  }
}

// Version-control and dependency trees are NEVER migrated: relocating a .git
// object store (or a package tree with junctions that loop back into one)
// physically severs the repo — the 2026-07-22 incident where the migration,
// walking a workspace that sat next to a live checkout, moved .git/objects out
// and destroyed the repo. These names are skipped at every recursion level, and
// any directory that IS a repo (contains a nested .git) is left in place whole.
const MIGRATE_NEVER = new Set([".git", ".worktrees", "node_modules", ".pnpm-store"]);

// Move files off the legacy install-dir workspace into the new Documents
// workspace. Per-entry and non-clobbering; falls back to copy+delete when a
// rename would cross devices. Best-effort — a failed entry is logged and
// skipped rather than aborting startup.
export function migrateWorkspace(oldWorkspace: string, newWorkspace: string): void {
  // A folder is never merged into itself: every file is its own collision and
  // stays, but every empty folder is deleted (2027-01-01: ./workspace, a link to
  // the Documents workspace, was migrated to that workspace).
  if (oldWorkspace === newWorkspace || isOneDirectory(oldWorkspace, newWorkspace)) return;
  // A source checkout is NEVER a user workspace. If the resolved "old workspace"
  // is itself a git repo root (has .git), refuse to migrate FROM it — moving its
  // files out guts the checkout. 2026-07-22: the server's cwd is the dev repo, so
  // the legacy-workspace resolution pointed here and relocated src/desktop/public
  // into Documents (the per-entry .git skip saved .git, but the source still had
  // to be left whole). Better to leave a mis-resolved source untouched than move it.
  if (existsSync(join(oldWorkspace, ".git"))) {
    logger.warn(`[config] refusing to migrate workspace FROM ${oldWorkspace}: it is a git checkout, not a workspace`);
    return;
  }
  // Mirror guard for the destination: migrating INTO a checkout root scatters
  // the user's workspace through a repo, and the FROM guard above then blocks
  // the return trip — a one-way door (2026-08-31: the whole Documents
  // workspace, apps included, was moved into the dev repo this way).
  if (existsSync(join(newWorkspace, ".git"))) {
    logger.warn(`[config] refusing to migrate workspace INTO ${newWorkspace}: it is a git checkout, not a workspace`);
    return;
  }
  mkdirSync(newWorkspace, { recursive: true });
  if (!existsSync(oldWorkspace)) return;
  let moved = 0;
  for (const entry of readdirSync(oldWorkspace)) {
    if (MIGRATE_NEVER.has(entry)) continue;
    const from = join(oldWorkspace, entry);
    const to = join(newWorkspace, entry);
    // Never relocate a nested repository — moving its .git is catastrophic.
    try {
      if (statSync(from).isDirectory() && existsSync(join(from, ".git"))) {
        logger.warn(`[config] workspace migrate skipped nested repo "${entry}" (has .git — left in place)`);
        continue;
      }
    } catch { /* stat race — fall through to the normal guarded move */ }
    if (existsSync(to)) {
      // Collision. If BOTH sides are directories, merge recursively instead of
      // skipping the whole subtree — otherwise a pre-created empty dir at the
      // destination (apps/images/videos/missions) strands the source's contents
      // and ensureWorkspaceLink then refuses to junction, leaving a split-brain
      // workspace (apps written to cwd, served from config.workspace). A
      // file-vs-anything collision is still left in place (never clobber).
      try {
        if (statSync(from).isDirectory() && statSync(to).isDirectory() && !isOneDirectory(from, to)) {
          migrateWorkspace(from, to);
          if (readdirSync(from).length === 0) rmSync(from, { recursive: true, force: true });
        }
      } catch (e) {
        logger.warn(`[config] workspace merge skipped "${entry}": ${(e as Error).message}`);
      }
      continue;
    }
    try {
      renameSync(from, to);
      moved++;
    } catch {
      try {
        cpSync(from, to, { recursive: true });
        rmSync(from, { recursive: true, force: true });
        moved++;
      } catch (e) {
        logger.warn(`[config] workspace migrate skipped "${entry}": ${(e as Error).message}`);
      }
    }
  }
  if (moved) logger.info(`[config] migrated ${moved} workspace item(s): ${oldWorkspace} → ${newWorkspace}`);
}

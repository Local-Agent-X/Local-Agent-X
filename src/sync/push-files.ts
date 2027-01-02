import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createLogger } from "../logger.js";
import { workspaceRoot, workspacePath } from "../config.js";
import { loadSettings, settingsPath } from "../settings.js";
import {
  BRAIN_BINARY_FILES,
  BRAIN_DIRS,
  TOMBSTONED_BRAIN_DIRS,
  BRAIN_DIR_EXTENSIONS,
  BRAIN_JSON_FILES,
  FIELDS_NOT_SYNCED,
  MISSION_FILES,
  type SyncConfig,
} from "./constants.js";
import { engineCheckoutMarker, mirrorDir, pruneUnsyncedEntries } from "./mirror.js";
import { exportFactsForSync } from "./facts-sync.js";
import { libraryTombstonePaths, tombstonePaths, writeTombstonesForDeletedApps } from "./tombstones.js";
import { fileSyncPaths, recordFileDeletions, recordSyncedFiles, workspaceLooksLost } from "./file-tombstones.js";
import { readSyncedNotes, recordSyncedNotes } from "./synced-notes.js";
import { forgetNoteBase, recordNoteBase } from "./note-merge.js";
import { pushSessions } from "./push-sessions.js";
import { withOwnFields } from "./pull-files/merge-helpers.js";

const logger = createLogger("sync.push-files");

// ── Push direction: local → sync repo (with deletion propagation) ──

/** memory/*.md into the repo, and the notes deleted here out of it. */
function pushMemoryNotes(dataDir: string, syncDir: string): void {
  const memDir = join(dataDir, "memory");
  const syncMemDir = join(syncDir, "memory");
  if (!existsSync(syncMemDir)) mkdirSync(syncMemDir, { recursive: true });

  // MIND.md is retired — facts moved to the indexed Facts DB
  // (see src/memory/tools/facts.ts). It must not propagate through sync:
  // union-merge would resurrect any old MIND.md content from another
  // machine, undoing the migration.
  const SYNC_SKIP_MEMORY_FILES = new Set(["MIND.md"]);

  const localMemFiles = new Set<string>();
  if (existsSync(memDir)) {
    for (const f of readdirSync(memDir)) {
      if (f.endsWith(".md") && !SYNC_SKIP_MEMORY_FILES.has(f)) {
        localMemFiles.add(f);
        const content = readFileSync(join(memDir, f), "utf-8");
        writeFileSync(join(syncMemDir, f), content, "utf-8");
        // The repo now holds this copy: the base the next pull measures the
        // other machine's changes against (note-merge.ts).
        recordNoteBase(dataDir, f, content);
      }
    }
  }
  // Delete from sync repo if deleted locally OR if it's a retired file.
  // Listing retired files here makes the deletion eventually-consistent —
  // first sync from any machine after this lands strips the file from
  // the shared repo, so subsequent pulls don't bring it back.
  // "Deleted locally" means this machine had the note at its last push or
  // pull: a note another machine added, which arrived in the repo with this
  // push's own `git pull` and has not been pulled into memory/ yet, is not a
  // local deletion and stays (synced-notes.ts).
  const synced = readSyncedNotes(dataDir);
  for (const f of readdirSync(syncMemDir)) {
    if (f.endsWith(".md") && ((!localMemFiles.has(f) && synced?.has(f)) || SYNC_SKIP_MEMORY_FILES.has(f))) {
      unlinkSync(join(syncMemDir, f));
      forgetNoteBase(dataDir, f);
    }
  }
  // Both sides now hold the local notes: a later pull may delete any of them
  // that another machine removes. A note only the repo holds is left out, so
  // the next push cannot take it for a local deletion before a pull brings it in.
  recordSyncedNotes(dataDir, localMemFiles);
}

export interface PushReport {
  /** The workspace was read as lost, so nothing missing from it was taken for a deletion (file-tombstones.ts). */
  workspaceLost: boolean;
  /** Apps missing here that nothing deleted, kept in the repo (tombstones.ts lostItems). */
  lostApps: string[];
}

/** What a push did not do as the files stood, for the message the Sync settings show. */
export function pushReportNotes(report: PushReport): string {
  const { lostApps, workspaceLost } = report;
  if (lostApps.length === 0) {
    return workspaceLost ? ". This computer's workspace files are missing, so nothing was deleted from the sync repo. The next download brings them back." : "";
  }
  const names = lostApps.slice(0, 10).join(", ") + (lostApps.length > 10 ? `, and ${lostApps.length - 10} more` : "");
  return `. ${lostApps.length} app(s) are missing from this computer's workspace but were not deleted in the app, so they were kept for your other computers and come back here with the next download: ${names}. To remove one everywhere, delete it on the Apps page.`;
}

export async function copyToSync(dataDir: string, syncDir: string, config: SyncConfig): Promise<PushReport> {
  const report: PushReport = { workspaceLost: false, lostApps: [] };
  pushMemoryNotes(dataDir, syncDir);

  // Sidebar pins (user-level UI state — per-user, not per-machine).
  // Extract just the `sidebarPins` key from settings.json and ship it
  // as its own file so machine-specific keys (port, voiceTier4Device,
  // etc.) don't ride along.
  if (existsSync(settingsPath())) {
    try {
      const rawPins = loadSettings().sidebarPins;
      const pins = Array.isArray(rawPins) ? rawPins : [];
      writeFileSync(join(syncDir, "sidebar-pins.json"), JSON.stringify(pins, null, 2));
    } catch (e) {
      logger.warn(`[sync] sidebar-pins push skipped: ${(e as Error).message}`);
    }
  }

  const configPath = join(dataDir, "config.json");
  if (existsSync(configPath)) {
    try {
      const cfg = JSON.parse(readFileSync(configPath, "utf-8"));
      delete cfg.authToken; delete cfg.openaiApiKey;
      writeFileSync(join(syncDir, "config-sanitized.json"), JSON.stringify(cfg, null, 2));
    } catch {}
  }

  // Only the logs changed here since the last push (push-sessions.ts).
  if (config.syncSessions) await pushSessions(dataDir, syncDir);

  // Unconditional: this cleans the MIRROR, so it must not depend on the source
  // workspace still existing or on workspace sync being on. A machine whose
  // workspace folder is gone, or that syncs protocols only, would otherwise
  // keep re-hashing excluded trees mirrored by an earlier build forever, and
  // keep a build's stale run record for every pull to write back.
  const mirroredWorkspace = join(syncDir, "workspace");
  const pruned = await pruneUnsyncedEntries(mirroredWorkspace);
  if (pruned.length > 0) logger.info(`[sync] pruned ${pruned.length} excluded entr${pruned.length === 1 ? "y" : "ies"} from the mirror: ${pruned.slice(0, 5).join(", ")}`);

  if (config.syncWorkspace) {
    const workspace = workspaceRoot();
    const checkout = engineCheckoutMarker(workspace);
    if (checkout) {
      // Refuse, do not skip around it: the user's real files are in there too
      // and will not be backed up until the checkout is moved out.
      logger.warn(`[sync] workspace NOT mirrored: ${checkout}. Move the checkout out of the workspace (git clone the engine somewhere else); the workspace is the user's files, not tooling state.`);
    } else if (existsSync(workspace)) {
      // Workspace push uses tombstone-driven deletion (see
      // writeTombstonesForDeletedApps + applyTombstones). The mirror is
      // additive-only so local-only apps on other machines aren't
      // obliterated when this machine pushes.
      const apps = tombstonePaths(dataDir, syncDir);
      const files = fileSyncPaths(dataDir, syncDir, workspace);
      const lost = report.workspaceLost = workspaceLooksLost(apps, files);
      report.lostApps = writeTombstonesForDeletedApps(apps, lost);
      // A file deleted inside an app leaves the mirror with a tombstone, or
      // the next pull copies it back (file-tombstones.ts).
      await recordFileDeletions(files, Date.now(), lost);
      await mirrorDir(workspace, mirroredWorkspace, /* additiveOnly */ true);
      await recordSyncedFiles(files, "push");
    }
  } else if (config.syncProtocols) {
    // Workspace sync is OFF but the user still wants protocols to flow
    // between machines. Mirror just workspace/protocols/ as a subset so
    // protocols + imported SKILL.md packs propagate without dragging
    // apps/files/downloads along. Additive — never delete remote entries
    // from a partial-subset push.
    const protocolsDir = workspacePath("protocols");
    if (existsSync(protocolsDir)) {
      const target = join(syncDir, "workspace", "protocols");
      if (!existsSync(target)) mkdirSync(target, { recursive: true });
      await mirrorDir(protocolsDir, target, /* additiveOnly */ true);
    }
  }

  if (config.syncCronJobs) {
    const cronDir = join(dataDir, "cron");
    const syncCronDir = join(syncDir, "cron");
    if (!existsSync(syncCronDir)) mkdirSync(syncCronDir, { recursive: true });
    if (existsSync(cronDir)) {
      for (const f of readdirSync(cronDir)) {
        if (f.endsWith(".json")) writeFileSync(join(syncCronDir, f), readFileSync(join(cronDir, f), "utf-8"));
      }
    }
  }

  // Brain backup — flat JSON files. Last-push-wins. Skip if file
  // doesn't exist locally (means the user never created that surface).
  for (const file of BRAIN_JSON_FILES) {
    if (!config.syncMissions && MISSION_FILES.has(file)) continue;
    const src = join(dataDir, file);
    if (!existsSync(src)) continue;
    try {
      const text = readFileSync(src, "utf-8");
      const sent = file in FIELDS_NOT_SYNCED ? JSON.stringify(withOwnFields(file, JSON.parse(text)), null, 2) : text;
      writeFileSync(join(syncDir, file), sent, "utf-8");
    } catch (e) {
      logger.warn(`[sync] brain push skipped ${file}: ${(e as Error).message}`);
    }
  }

  // Brain backup — directory trees. Additive so a push from one
  // machine can't wipe sync-repo entries another machine pushed but
  // hasn't been pulled back here yet. Matches the additive pull on
  // the other side (sync/pull-files.ts) and the workspace push, which
  // has used additive for the same "don't delete other machines' work"
  // reason since the tombstone system landed.
  for (const dir of BRAIN_DIRS) {
    const src = join(dataDir, dir);
    if (!existsSync(src)) continue;
    try {
      // A brand or a skin is a folder that can be deleted, and the mirror never
      // deletes, so a removed one travels as a tombstone (tombstones.ts).
      if (TOMBSTONED_BRAIN_DIRS.has(dir)) writeTombstonesForDeletedApps(libraryTombstonePaths(dataDir, syncDir, dir));
      await mirrorDir(src, join(syncDir, dir), /* additiveOnly */ true, BRAIN_DIR_EXTENSIONS[dir]);
    } catch (e) {
      logger.warn(`[sync] brain push skipped dir ${dir}: ${(e as Error).message}`);
    }
  }

  // Brain backup — binary files (currently memory.db). Copy the .db
  // alone; WAL/SHM sidecars are intentionally NOT shipped because
  // SQLite reconstructs them on first read and shipping stale
  // sidecars can corrupt the DB on the destination.
  for (const file of BRAIN_BINARY_FILES) {
    const src = join(dataDir, file);
    if (!existsSync(src)) continue;
    try {
      const data = readFileSync(src);
      if (data.length > 100 * 1024 * 1024) {
        logger.warn(`[sync] brain push skipped ${file}: size ${data.length} exceeds 100MB cap`);
        continue;
      }
      writeFileSync(join(syncDir, file), data);
    } catch (e) {
      logger.warn(`[sync] brain push skipped ${file}: ${(e as Error).message}`);
    }
  }

  // Facts DB sync — durable knowledge cross-machine layer. We export ONLY
  // the facts table (+ derived entity_mentions) as JSONL, not the whole
  // 1.5 GB memory.db, because chunks / FTS / embedding cache are either
  // machine-specific or rederivable. ~700 facts ≈ 350 KB; scales linearly.
  try {
    const r = exportFactsForSync(dataDir, syncDir);
    if (r.exported > 0) logger.info(`[sync] exported ${r.exported} facts to facts.jsonl`);
  } catch (e) {
    logger.warn(`[sync] facts export skipped: ${(e as Error).message}`);
  }
  return report;
}

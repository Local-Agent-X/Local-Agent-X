/**
 * Putting an update's files back: the restore loop of the update-rollback
 * transaction (update-rollback.ts owns the journal, its binding checks and
 * its writes; this module owns the order and the progress).
 *
 * Resumable. The journal records the files restored so far, every
 * CHECKPOINT_EVERY files or CHECKPOINT_MS, whichever comes first, so a
 * restore that is killed (a Repair click, a quit, a crash) goes on from its
 * last checkpoint instead of from the first file: in December 2026 a 27,293-file
 * restore was killed at about 19,000 files and began again from 0, every boot.
 * A file the journal says is restored is still checked against the bytes it
 * should hold, and restored again if it does not.
 *
 * Every backup still to be restored is verified before the first write, so a
 * corrupt backup stops the restore with nothing changed; one a previous
 * attempt already restored was verified by that attempt.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { forEachFile } from "./update-file-pool.js";
import type { UpdateRollbackEntry, UpdateRollbackJournal } from "./update-rollback-state.js";

const CHECKPOINT_EVERY = 2_000;
const CHECKPOINT_MS = 10_000;

export async function fileDigest(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

/** How far a restore has got: verifying the backups, then restoring files. */
export type RestoreProgress = (phase: "verifying" | "restoring", done: number, total: number) => void;

/** The transaction's own checked operations, bound to its current journal. */
export interface RestoreSteps {
  backupRoot: string;
  assertEntryPaths(entry: UpdateRollbackEntry): Promise<void>;
  copy(backup: string, target: string, entry: UpdateRollbackEntry): Promise<void>;
  matchesRestored(target: string, entry: UpdateRollbackEntry): Promise<boolean>;
  /** Records `restored` in the journal, durably. */
  checkpoint(restored: string[]): Promise<void>;
  fault(point: string): void;
}

async function verifyPendingBackups(
  order: UpdateRollbackEntry[], finished: Set<string>, steps: RestoreSteps, onProgress: RestoreProgress, workers?: number,
): Promise<void> {
  const pending = order.filter((entry) => entry.existed && !finished.has(entry.path));
  onProgress("verifying", 0, pending.length);
  let checked = 0;
  await forEachFile(pending, async (entry) => {
    await steps.assertEntryPaths(entry);
    if (await fileDigest(join(steps.backupRoot, entry.path)) !== entry.sha256) {
      throw new Error(`Rollback backup failed integrity verification: ${entry.path}`);
    }
    onProgress("verifying", ++checked, pending.length);
  }, workers);
}

async function restoreEntry(journal: UpdateRollbackJournal, entry: UpdateRollbackEntry, steps: RestoreSteps): Promise<void> {
  const target = join(journal.installRoot, entry.path);
  if (!entry.existed) {
    await steps.assertEntryPaths(entry);
    await rm(target, { force: true });
    return;
  }
  const backup = join(steps.backupRoot, entry.path);
  if (await fileDigest(backup) !== entry.sha256) throw new Error(`Rollback backup failed integrity verification: ${entry.path}`);
  await mkdir(dirname(target), { recursive: true });
  await steps.assertEntryPaths(entry);
  await steps.copy(backup, target, entry);
}

/** How often a restore checkpoints, and how many files are in flight at
 *  once (update-file-pool.ts); tests make checkpoints frequent. */
export interface CheckpointLimits { every?: number; ms?: number; now?: () => number; workers?: number }

/** Restores every entry, several at a time (update-file-pool.ts), handing
 *  them out in reverse journal order; returns the paths restored. */
export async function restoreEntries(
  journal: UpdateRollbackJournal, steps: RestoreSteps, onProgress: RestoreProgress = () => {}, limits: CheckpointLimits = {},
): Promise<string[]> {
  const { every = CHECKPOINT_EVERY, ms = CHECKPOINT_MS, now = Date.now, workers } = limits;
  const restored = [...(journal.restoreComplete ?? [])];
  const finished = new Set(restored);
  const order = [...journal.entries].reverse();
  await verifyPendingBackups(order, finished, steps, onProgress, workers);
  let unsaved = 0;
  let savedAt = now();
  let walked = 0;
  // One checkpoint at a time: it rewrites the journal the next one binds to.
  // Files go on being restored while it is written; it records only those
  // whose restore had finished when it began.
  let saving = false;
  onProgress("restoring", 0, order.length);
  await forEachFile(order, async (entry) => {
    await steps.assertEntryPaths(entry);
    const target = join(journal.installRoot, entry.path);
    if (!finished.has(entry.path) || !await steps.matchesRestored(target, entry)) {
      await restoreEntry(journal, entry, steps);
      if (!finished.has(entry.path)) { finished.add(entry.path); restored.push(entry.path); unsaved++; }
      steps.fault(`after-restore-entry:${entry.path}`);
    }
    onProgress("restoring", ++walked, order.length);
    if (!saving && (unsaved >= every || (unsaved > 0 && now() - savedAt >= ms))) {
      saving = true;
      unsaved = 0;
      try { await steps.checkpoint([...restored]); } finally { saving = false; savedAt = now(); }
    }
  }, workers);
  return restored;
}

// GENERATED from src/desktop-contract/boot-status.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// What the server is doing before it listens, for the desktop's splash. The
// server writes it (src/update-boot-status.ts) while a long boot step runs —
// today, undoing an update that did not finish — and removes it when the step
// ends; the desktop reads it (desktop/src/boot-progress.ts) to show progress
// and to tell a slow boot from a stuck one. A file, not a message: it is read
// before HTTP is up, and it outlives the process that wrote it, so a reader
// can see that progress stopped.

import { join } from "node:path";
import { laxDataDir } from "./data-dir.js";

export const BOOT_STATUS_FILE = "boot-status.json";

export function bootStatusPath(dataDir: string = laxDataDir()): string {
  return join(dataDir, BOOT_STATUS_FILE);
}

/** The long boot steps that report. */
export type BootStatusTask = "update-rollback" | "update-finish";

/** Where in its step the server is: checking the backups it will restore,
 *  putting files back, or the last writes once the files are in place. */
export type BootStatusPhase = "verifying" | "restoring" | "finishing";

export interface BootStatus {
  version: 1;
  task: BootStatusTask;
  phase: BootStatusPhase;
  /** Files done in this phase, and the phase's total (0 when it has none). */
  done: number;
  total: number;
  /** The process writing it: a status whose writer is gone is not advancing. */
  pid: number;
  /** Epoch ms: when the step began, and when this status was written. */
  startedAt: number;
  updatedAt: number;
}

const TASKS: readonly string[] = ["update-rollback", "update-finish"];
const PHASES: readonly string[] = ["verifying", "restoring", "finishing"];
const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/** The status in `value`, or null for anything that is not one. */
export function parseBootStatus(value: unknown): BootStatus | null {
  const s = value as Partial<BootStatus> | null;
  if (!s || s.version !== 1 || !TASKS.includes(s.task as string) || !PHASES.includes(s.phase as string)) return null;
  if (!count(s.done) || !count(s.total) || s.done > s.total && s.total > 0) return null;
  if (!count(s.pid) || !count(s.startedAt) || !count(s.updatedAt)) return null;
  return s as BootStatus;
}

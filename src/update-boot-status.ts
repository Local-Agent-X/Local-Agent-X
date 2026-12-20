/**
 * Writes the boot status (desktop-contract/boot-status.ts) while a long boot
 * step runs, so the desktop's splash can show it before the server listens.
 *
 * At most one write per THROTTLE_MS, plus every phase change and the last
 * count of a phase, so the file tracks a 27k-file restore without becoming
 * its cost. Each write replaces the file whole (temp + rename): a reader
 * never sees half a status. Best-effort throughout: a status that cannot be
 * written costs the splash its detail, never the boot.
 */
import { renameSync, rmSync, writeFileSync } from "node:fs";
import {
  bootStatusPath, type BootStatus, type BootStatusPhase, type BootStatusTask,
} from "./desktop-contract/boot-status.js";

const THROTTLE_MS = 500;

export interface BootStatusWriter {
  /** The step is at `done` of `total` in `phase`. */
  report(phase: BootStatusPhase, done: number, total: number): void;
  /** The step ended: the file goes, so a later boot does not read it. */
  clear(): void;
}

/** Removes the status file: at the end of a step, and at boot for one a
 *  killed process left (its writer is gone; a new one writes afresh). */
export function clearBootStatus(dataDir: string): void {
  try { rmSync(bootStatusPath(dataDir), { force: true }); } catch { /* a stale status names a dead pid, which the desktop reads as not advancing */ }
}

export function createBootStatusWriter(dataDir: string, task: BootStatusTask, now: () => number = Date.now): BootStatusWriter {
  const path = bootStatusPath(dataDir);
  const startedAt = now();
  let lastWrite = 0;
  let lastPhase: BootStatusPhase | null = null;
  const write = (status: BootStatus): void => {
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(status), "utf-8");
      renameSync(temporary, path);
    } catch { /* the splash shows less; the boot step goes on */ }
  };
  return {
    report(phase, done, total) {
      const t = now();
      const due = phase !== lastPhase || done >= total || t - lastWrite >= THROTTLE_MS;
      if (!due) return;
      lastWrite = t;
      lastPhase = phase;
      write({ version: 1, task, phase, done, total, pid: process.pid, startedAt, updatedAt: t });
    },
    clear() { clearBootStatus(dataDir); },
  };
}

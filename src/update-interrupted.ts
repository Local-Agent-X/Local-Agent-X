/**
 * The record that an update was interrupted and undone, so the next attempt
 * says it is a retry. Without it, a relaunch during an install undid the
 * update at boot and the app then started downloading the same version again
 * with no word of why.
 *
 * Written by boot recovery (ota-update.ts) when it undoes an update; cleared
 * once an update is verified. The progress bar (update-progress.ts) and the
 * update check (update-service.ts) show its notice while it stands.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getLaxDir } from "./lax-data-dir.js";

export const INTERRUPTED_NOTICE = "The last update was interrupted and undone. Trying again…";

export interface InterruptedUpdate { targetVersion: string; previousVersion: string; undoneAt: string }

const recordPath = (laxDir: string): string => join(laxDir, "update-interrupted.json");

export function recordInterruptedUpdate(laxDir: string, record: InterruptedUpdate): void {
  try { writeFileSync(recordPath(laxDir), JSON.stringify(record)); } catch { /* the retry runs without its notice */ }
}

export function readInterruptedUpdate(laxDir: string = getLaxDir()): InterruptedUpdate | null {
  try {
    const value = JSON.parse(readFileSync(recordPath(laxDir), "utf-8")) as Partial<InterruptedUpdate>;
    return typeof value.targetVersion === "string" && typeof value.undoneAt === "string" ? value as InterruptedUpdate : null;
  } catch {
    return null;
  }
}

export function clearInterruptedUpdate(laxDir: string = getLaxDir()): void {
  try { rmSync(recordPath(laxDir), { force: true }); } catch { /* a stale notice says "trying again" once more */ }
}

/** The notice to show while a retry runs, else null. */
export function interruptedUpdateNotice(laxDir?: string): string | null {
  return readInterruptedUpdate(laxDir) ? INTERRUPTED_NOTICE : null;
}

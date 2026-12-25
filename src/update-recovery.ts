import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeTreeAroundLinks } from "./agency/worktree-junctions.js";
import { createLogger } from "./logger.js";
import { gateDetailTail } from "./self-edit/gate-detail-tail.js";

const logger = createLogger("update-recovery");

/**
 * Local-only update-health tracking + self-repair. No telemetry, no network —
 * everything lives in <laxDir>/update-health.json and is surfaced in-app.
 *
 * Purpose: an update that fails silently and repeatedly is exactly how the
 * 2026-07 wedge stayed invisible until three machines were stuck. Here the app
 * NOTICES repeated failures and, past a small threshold, clears the transient
 * update state that a stuck update leaves behind (the rollback journal + any
 * half-downloaded tarball) so the NEXT attempt starts clean — turning "stuck
 * forever" into "self-recovers on the next try", and making the failure visible
 * either way.
 *
 * Deliberately NOT an auto-retry loop: it repairs state and reports, the retry
 * is still user/next-cycle initiated, so a genuinely broken release can't spin.
 */
export interface UpdateHealth {
  consecutiveFailures: number;
  lastError?: string;
  repairAttempted: boolean;
}

const HEALTH_FILE = "update-health.json";
const clean: UpdateHealth = { consecutiveFailures: 0, repairAttempted: false };

/** Number of consecutive failures after which we clear stale update state. */
export const REPAIR_THRESHOLD = 2;

export function readUpdateHealth(laxDir: string): UpdateHealth {
  try {
    const value = JSON.parse(readFileSync(join(laxDir, HEALTH_FILE), "utf-8")) as Partial<UpdateHealth>;
    return {
      consecutiveFailures: Number.isInteger(value.consecutiveFailures) ? Math.max(0, value.consecutiveFailures as number) : 0,
      lastError: typeof value.lastError === "string" ? value.lastError : undefined,
      repairAttempted: value.repairAttempted === true,
    };
  } catch {
    return { ...clean };
  }
}

function write(laxDir: string, health: UpdateHealth): void {
  try { writeFileSync(join(laxDir, HEALTH_FILE), JSON.stringify(health), { encoding: "utf-8" }); }
  catch { /* health tracking is best-effort; never let it break an update */ }
}

/** Clear the counter after any successful update (or "already up to date"). */
export function recordUpdateSuccess(laxDir: string): void {
  write(laxDir, { ...clean });
}

/** Record a failure and return the updated health (caller decides on repair). */
export function recordUpdateFailure(laxDir: string, detail: string): UpdateHealth {
  const prev = readUpdateHealth(laxDir);
  const next: UpdateHealth = {
    consecutiveFailures: prev.consecutiveFailures + 1,
    lastError: gateDetailTail(detail, 300),
    repairAttempted: prev.repairAttempted,
  };
  write(laxDir, next);
  return next;
}

/**
 * Remove the transient state a stuck update leaves behind — the rollback
 * transaction directory (the 2026-07 wedge source) and any partially-downloaded
 * update payload. Only ever touches those two laxDir-scoped subpaths; never the
 * config, history, or installed-source records. Returns what it cleared. Never
 * throws. Safe to call only when updates are already failing (nothing in flight
 * is worth preserving once attempts are consistently failing).
 *
 * Each entry goes on its own first: an extract a crash left in `updates` can
 * still hold its links to the live install's node_modules.
 */
export async function repairStuckUpdateState(laxDir: string): Promise<string[]> {
  const cleared: string[] = [];
  for (const rel of ["update-rollback", "updates"]) {
    const target = join(laxDir, rel);
    if (existsSync(target) && await clearStateDir(target)) cleared.push(rel);
  }
  return cleared;
}

async function clearStateDir(dir: string): Promise<boolean> {
  const keep = (path: string) => (reason: string) => logger.warn(`[update] stale update state kept at ${path}: ${reason}`);
  let entries: string[] = [];
  // A link's entries are someone else's; removing `dir` below drops the link.
  try { if (!lstatSync(dir).isSymbolicLink()) entries = readdirSync(dir); } catch { return false; }
  let emptied = true;
  for (const name of entries) {
    const path = join(dir, name);
    if (!await removeTreeAroundLinks(path, keep(path))) emptied = false;
  }
  return emptied && await removeTreeAroundLinks(dir, keep(dir));
}

/** Mark that repair has been attempted for the current failure streak (so it
 *  runs once per streak, not every failure). */
export function markRepairAttempted(laxDir: string): void {
  write(laxDir, { ...readUpdateHealth(laxDir), repairAttempted: true });
}

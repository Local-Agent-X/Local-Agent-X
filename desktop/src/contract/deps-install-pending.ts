// GENERATED from src/desktop-contract/deps-install-pending.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// The record of a package folder whose node_modules may not match its lockfile:
// an update's npm install that Windows refused because a file was in use, that
// failed, or that never got to finish. The server's update pipeline writes it
// (src/update-live-deps.ts). The next desktop launch installs again before the
// server starts (desktop/src/reconcile-deps.ts); a server run without the
// desktop does it at its own boot (src/update-boot-recovery.ts). Whoever's
// install succeeds clears it.
//
// Keyed by the package folder itself, so two installs sharing a data directory
// never answer for each other. A corrupt record reads as none and never blocks
// a boot.

import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { depsInstallPendingPath } from "./data-dir.js";

export interface PendingDepsInstall {
  /** The package folder, as it was written. */
  dir: string;
  since: string;
  detail: string;
}

function samePlace(a: string, b: string): boolean {
  const key = (path: string): string => {
    let real = resolve(path);
    try { real = realpathSync(real); } catch { /* gone: compare it as named */ }
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return key(a) === key(b);
}

function isRecord(value: unknown): value is PendingDepsInstall {
  const v = value as Partial<PendingDepsInstall> | null;
  return typeof v?.dir === "string" && typeof v.since === "string" && typeof v.detail === "string";
}

/** Every folder on record that still exists. */
function readAll(path: string): PendingDepsInstall[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return Array.isArray(parsed) ? parsed.filter(isRecord).filter((r) => existsSync(r.dir)) : [];
  } catch { return []; } // absent or corrupt
}

function writeAll(path: string, records: PendingDepsInstall[]): void {
  if (records.length === 0) rmSync(path, { force: true });
  else writeFileSync(path, JSON.stringify(records, null, 2));
}

/** What is owed to package folder `dir`, or null when nothing is. */
export function pendingDepsInstall(dir: string, path: string = depsInstallPendingPath()): PendingDepsInstall | null {
  return readAll(path).find((r) => samePlace(r.dir, dir)) ?? null;
}

/** Records that `dir` still needs its install. The first `since` is kept.
 *  Throws when the record cannot be written. */
export function recordDepsInstallPending(dir: string, detail: string, path: string = depsInstallPendingPath()): void {
  const records = readAll(path);
  const since = records.find((r) => samePlace(r.dir, dir))?.since ?? new Date().toISOString();
  writeAll(path, [...records.filter((r) => !samePlace(r.dir, dir)), { dir: resolve(dir), since, detail: detail.slice(0, 500) }]);
}

/** `dir`'s install succeeded. A record that cannot be removed costs one more
 *  install at the next launch. */
export function clearDepsInstallPending(dir: string, path: string = depsInstallPendingPath()): void {
  try {
    if (existsSync(path)) writeAll(path, readAll(path).filter((r) => !samePlace(r.dir, dir)));
  } catch { /* see above */ }
}

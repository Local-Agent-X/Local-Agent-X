// GENERATED from src/desktop-contract/desktop-exit.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// How the desktop app's last run ended, seen from outside it.
//
// An app that is killed, or that dies too fast to write a dump, leaves nothing
// of its own behind: on 2026-12-29 the main process vanished mid-turn and
// neither its log, a dump nor Windows' event log said how. The server outlives
// it by a few seconds and can still read its exit code, so the server writes
// this file (src/parent-watch.ts) and the next start puts it in the crash
// report (desktop/src/crash-report.ts).

import { readFileSync, writeFileSync } from "node:fs";
import { desktopExitPath } from "./data-dir.js";

export interface MemorySample {
  at: string;
  /** Physical memory free, in bytes. */
  freeRam: number;
  /** Windows only: what programs can still allocate before the page file has
   *  to grow, and that limit now, in bytes. Null elsewhere. */
  freeCommit: number | null;
  commitLimit: number | null;
}

export interface DesktopExit {
  pid: number;
  /** When the server noticed; the app ended up to one heartbeat earlier. */
  noticedAt: string;
  /** The exit code as an unsigned 32-bit number, or null when it could not be read. */
  exitCode: number | null;
  /** The last readings before the end, oldest first. */
  memory: MemorySample[];
}

export function writeDesktopExit(exit: DesktopExit, dataDir?: string): void {
  writeFileSync(desktopExitPath(dataDir), JSON.stringify(exit, null, 2), { mode: 0o600 });
}

/** What the server recorded about the run `pid`, or null when it recorded
 *  nothing about that one. */
export function readDesktopExit(pid: number, dataDir?: string): DesktopExit | null {
  try {
    const raw = JSON.parse(readFileSync(desktopExitPath(dataDir), "utf-8")) as Partial<DesktopExit>;
    return raw.pid === pid && typeof raw.noticedAt === "string" && Array.isArray(raw.memory) ? raw as DesktopExit : null;
  } catch {
    return null;
  }
}

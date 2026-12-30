// Server lifecycle binding — keeps the server tied to whatever spawned it
// (Electron, supervisor, npm run dev) so orphans don't accumulate after
// abnormal parent exits.
//
// Three jobs:
//   1. Single-instance enforcement. If another LAX server already owns
//      the pidfile and is alive, refuse to boot (the launcher should kill
//      it first; see desktop/src/main.ts handshake).
//   2. Pidfile so the launcher can identify whether the server on the port
//      is the one it spawned (matches parentPid in the file) or a stale
//      orphan (parentPid mismatch) that needs to be killed and replaced.
//   3. Heartbeat. When LAX_PARENT_PID is set, poll every 5s; if the parent
//      process died, record how it ended (parent-watch.ts) and exit
//      voluntarily so the next launch starts clean.
//
// OS-level guarantees (Job Object on Windows, default in libuv) handle the
// common case where the parent dies cleanly. This module is the recovery
// layer for the cases libuv misses (force-kill, power-off-then-stale-file,
// foreign-launcher).

import { existsSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { laxDataDir, serverPidPath } from "./desktop-contract/data-dir.js";
import { DESKTOP_ENV } from "./desktop-contract/env.js";
import { EXIT_ALREADY_RUNNING } from "./desktop-contract/exit-codes.js";
import { readServerPidFile, type ServerPidFile } from "./desktop-contract/pidfile.js";
import { isPidAlive, isOurServerProcess } from "./desktop-contract/pid-probe.js";

import { createLogger } from "./logger.js";
import { watchParent } from "./parent-watch.js";
import { acquireDataDirLock } from "./datadir-lock.js";

const logger = createLogger("lifecycle");

const LAX_DIR = laxDataDir();
const PIDFILE = serverPidPath(LAX_DIR);
const HEARTBEAT_MS = 5_000;

const readPidFile = (): ServerPidFile | null => readServerPidFile(PIDFILE);

function writePidFile(parentPid: number | undefined): void {
  if (!existsSync(LAX_DIR)) mkdirSync(LAX_DIR, { recursive: true, mode: 0o700 });
  const payload: ServerPidFile = {
    pid: process.pid,
    parentPid,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(PIDFILE, JSON.stringify(payload, null, 2), { mode: 0o600 });
}

function removePidFile(): void {
  try {
    // Only delete if it still names us — a launcher that killed us may have
    // already written a fresh pidfile for its replacement server.
    const f = readPidFile();
    if (f && f.pid === process.pid) unlinkSync(PIDFILE);
  } catch {}
}

export async function initLifecycle(): Promise<void> {
  // Primary, self-cleaning single-instance guard: a loopback lock keyed to
  // the data-dir. The OS reclaims it the instant the holder dies (clean exit,
  // crash, OR taskkill /F), so unlike the pidfile below it can never go
  // stale. This closes the hole where a force-killed server left a dead-pid
  // pidfile and a second instance (e.g. an LAX_PORT launch on the same
  // ~/.lax) read it as "stale, proceed" and booted anyway — N servers then
  // shared one data-dir, each pegging a core. Refuses (exit 75) only when the
  // port's holder confirms it's a LAX server; fails open otherwise.
  await acquireDataDirLock(LAX_DIR);

  // Secondary check + launcher identity. A stale pidfile (PID dead OR recycled
  // to a non-node process — happens routinely on Windows after a reboot) is
  // harmless: we delete it and overwrite below. A live foreign node
  // process means a previous server is still running; refuse to start so
  // we don't double-bind ports or fight over the audit DB. (The desktop
  // launcher also reads this file to identify/reclaim an orphan server.)
  const existing = readPidFile();
  if (existing && existing.pid !== process.pid) {
    if (isOurServerProcess(existing.pid)) {
      logger.error(
        `[lifecycle] Refusing to start — server already running (pid ${existing.pid}, ` +
        `started ${existing.startedAt}). The launcher should kill it before respawning.`,
      );
      process.exit(EXIT_ALREADY_RUNNING); // recoverable: the launcher kills the holder and retries
    }
    // Stale (PID dead or recycled). Drop the file so writePidFile() below
    // writes a clean one for us.
    try { unlinkSync(PIDFILE); } catch {}
  }

  const parentPidRaw = process.env[DESKTOP_ENV.PARENT_PID];
  const parentPid = parentPidRaw ? Number(parentPidRaw) : undefined;
  writePidFile(parentPid);

  // Pidfile cleanup runs on ANY exit (clean, crash-exit, or the graceful
  // shutdown's process.exit) via this one 'exit' listener. We deliberately do
  // NOT register SIGINT/SIGTERM handlers here (SV-2): the canonical
  // graceful-shutdown owner is registerShutdown() in server/lifecycle.ts,
  // which flushes the memory index, stops dev-servers, closes browsers and
  // cleans worktrees before exiting. Node fires signal listeners in
  // registration order, and this module initialises before startServer — so a
  // synchronous process.exit() here would preempt all of that on Ctrl+C,
  // orphaning dev-servers/Chrome/worktrees and dropping the last memory push.
  // The graceful handler's process.exit(0) still triggers this 'exit'
  // listener, so the pidfile is removed; in the brief boot window before
  // registerShutdown runs, Node's default signal behaviour terminates the
  // process and the pidfile goes stale — which acquireDataDirLock/readPidFile
  // already treat as reclaimable.
  process.on("exit", removePidFile);

  if (parentPid && Number.isInteger(parentPid)) {
    logger.info(`[lifecycle] heartbeat bound to parent pid ${parentPid}`);
    const watch = watchParent(parentPid);
    const timer = setInterval(() => {
      if (isPidAlive(parentPid)) {
        watch.sample();
      } else {
        logger.warn(`[lifecycle] parent ${parentPid} is gone (${watch.recordExit(LAX_DIR)}) — shutting down`);
        clearInterval(timer);
        removePidFile();
        process.exit(0);
      }
    }, HEARTBEAT_MS);
    timer.unref(); // don't block process exit
  }
}

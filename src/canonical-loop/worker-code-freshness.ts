/**
 * Whether a worker process started now would run the code this server runs.
 *
 * A delegated run placed on the process backend starts a child that loads
 * LAX's code from disk at that moment, and checks every tool against the
 * fingerprint the server recorded from the code it loaded at boot
 * (agent-runner/runtime-surface.ts). Rebuild LAX under a running server (a
 * merge into the checkout it runs from, then `npm run build`) and every run
 * spawned after it failed on its first turn, before a model call, with
 * `runtime_reconstruction_failed`: four workers in a row, 2026-12-11. The
 * check was right to refuse a child whose tools differ; placing the run there
 * was the mistake.
 *
 * tsc rewrites every file it emits, so the worker entry's stamp moving since
 * boot says the code on disk is not the code in memory. A run is then placed
 * in this process, whose code is the one its tools were fingerprinted from,
 * until LAX restarts.
 */
import { statSync } from "node:fs";
import { createLogger } from "../logger.js";

const logger = createLogger("execution");

function stampOf(path: string): string | null {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null;
  }
}

export interface WorkerCodeFreshness {
  /** True while the worker entry on disk is the one this process started with. */
  current(): boolean;
}

export function watchWorkerCode(entryPath: string, stamp: (p: string) => string | null = stampOf): WorkerCodeFreshness {
  const atBoot = stamp(entryPath);
  let warned = false;
  return {
    current() {
      if (atBoot === null) return true; // nothing to compare: as before
      if (stamp(entryPath) === atBoot) return true;
      if (!warned) {
        warned = true;
        logger.warn(`LAX's code on disk changed since this server started (${entryPath}); delegated runs run in this process until LAX restarts`);
      }
      return false;
    },
  };
}

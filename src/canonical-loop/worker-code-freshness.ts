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
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createLogger } from "../logger.js";

const logger = createLogger("execution");

/**
 * The build this process runs: dist/.build-id, a hash of the compiled code
 * written by scripts/bundle-server.mjs before it bundles the server. The
 * bundled server and an unbundled worker child print the same function
 * differently (renamed variables, no comments), so a tool's identity across
 * the two is this id, not its code text (agent-runner/runtime-surface.ts).
 *
 * Null when there is no id to trust: running from source (no dist/ beside
 * this module), or an id older than the code beside it (tsc ran again without
 * the bundle step, so the id names an earlier build). Code text is then the
 * same on both sides and is compared as before.
 */
export function readBuildId(
  idPath: string,
  codePath: string,
  stat: (p: string) => number | null = mtimeOf,
): string | null {
  const idAt = stat(idPath);
  const codeAt = stat(codePath);
  if (idAt === null || codeAt === null || idAt < codeAt) return null;
  try {
    return readFileSync(idPath, "utf8").trim() || null;
  } catch {
    return null;
  }
}

function mtimeOf(path: string): number | null {
  try { return statSync(path).mtimeMs; } catch { return null; }
}

// Read once, when this module loads at boot: a rebuild later does not change
// the code already in memory.
const BUILD_ID = readBuildId(
  fileURLToPath(new URL("../.build-id", import.meta.url)),
  fileURLToPath(new URL("./process-worker-entry.js", import.meta.url)),
);

export function runningBuildId(): string | null {
  return BUILD_ID;
}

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

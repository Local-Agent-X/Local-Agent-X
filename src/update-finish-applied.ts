/**
 * Finishing an update that stopped after every file was copied.
 *
 * The rollback journal reads "applied" once the new files are all in place.
 * What the land step (update-rolling.ts) still had to do then is install the
 * dependencies that changed, record the installed commit, and mark the
 * transaction verified. A quit, a crash or a dropped process in that window
 * used to make the next boot undo the whole update; this does those steps
 * instead. The tree it finishes is the one the update built and test-booted
 * before it landed (update-extracted-validation.ts).
 *
 * Dependencies: the same `npm install --no-save` the land step runs
 * (syncLiveDeps), for each package whose manifest or lockfile the update
 * wrote. A Windows file lock defers it to the desktop's pre-server reconcile,
 * as the land step does; any other npm failure returns false, and the caller
 * undoes the update.
 */
import { join } from "node:path";

import { createLogger } from "./logger.js";
import { readUpdateHistory, upsertAppliedHistory } from "./ota-update-state.js";
import { noteLiveDepsBehind } from "./update-deps-record.js";
import type { UpdateRollbackJournal } from "./update-rollback.js";

const logger = createLogger("ota-update");

export interface FinishAppliedSteps {
  historyPath: string;
  writeInstalledCommit(commit: string): Promise<void>;
  /** Marks the transaction verified and clears it. */
  markVerified(commit: string): Promise<void>;
  onStart?(): void;
  /** Installs a package's dependencies; syncLiveDeps by default. */
  installDeps?(dir: string): Promise<{ deferred: boolean }>;
}

const PACKAGE_FILES = ["package.json", "package-lock.json"];

/** The package folders (relative) whose dependencies the update changed. */
export function packagesWithChangedDeps(journal: UpdateRollbackJournal): string[] {
  const touched = new Set(journal.entries.map((entry) => entry.path.replace(/\\/g, "/")));
  return ["", "desktop"].filter((dir) => PACKAGE_FILES.some((file) => touched.has(dir ? `${dir}/${file}` : file)));
}

/** Finishes `journal`'s update; false when it could not be finished. */
export async function finishAppliedUpdate(installDir: string, journal: UpdateRollbackJournal, steps: FinishAppliedSteps): Promise<boolean> {
  const commit = journal.targetVersion;
  if (!/^[0-9a-f]{40}$/.test(commit)) return false;
  steps.onStart?.();
  logger.info(`[ota] finishing update ${commit.slice(0, 7)}: its files were all copied before it stopped`);
  const install = steps.installDeps ?? (async (dir: string) => (await import("./update-live-deps.js")).syncLiveDeps(dir));
  const installed: string[] = [];
  try {
    for (const dir of packagesWithChangedDeps(journal)) {
      const packageDir = dir ? join(installDir, dir) : installDir;
      const { deferred } = await install(packageDir);
      installed.push(packageDir);
      if (deferred) logger.warn(`[ota] dependencies of ${dir || "the server"} deferred to the next launch's reconcile`);
    }
    // The land step records the update right after the copy; a stop before
    // that record leaves none, and an existing one is kept as written.
    const history = await readUpdateHistory(steps.historyPath);
    if (!history.some((entry) => entry.transactionId === journal.id)) {
      await upsertAppliedHistory(steps.historyPath, {
        version: commit.slice(0, 7), appliedAt: journal.startedAt, status: "applied",
        previousVersion: journal.previousVersion, targetVersion: commit, transactionId: journal.id,
      });
    }
    await steps.writeInstalledCommit(commit);
    await steps.markVerified(commit);
  } catch (error) {
    logger.warn(`[ota] could not finish update ${commit.slice(0, 7)}, undoing it: ${(error as Error).message}`);
    for (const dir of installed) noteLiveDepsBehind(dir, "the update was undone");
    return false;
  }
  logger.info(`[ota] finished update ${commit.slice(0, 7)}`);
  return true;
}

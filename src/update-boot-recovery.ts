/**
 * The server's first boot step: dealing with an update a quit, crash or
 * Relaunch left part-way (OTAManager.recoverAtBoot finishes or undoes it).
 *
 * Undoing one puts the previous version's files back underneath this
 * process, which loaded the update's code. Under the desktop it then exits
 * with EXIT_RELAUNCH_AFTER_ROLLBACK, and the desktop starts the server again
 * on the restored files (desktop/src/server-process.ts). Standalone, it
 * carries on, as before.
 */
import { DESKTOP_ENV } from "./desktop-contract/env.js";
import { EXIT_RELAUNCH_AFTER_ROLLBACK } from "./desktop-contract/exit-codes.js";
import { liveDepsBehind } from "./update-deps-record.js";
import { OTAManager, type UpdateRecovery } from "./ota-update.js";

interface BootLog { info(message: string): void; warn(message: string): void }

export async function recoverUpdateAtBoot(log: BootLog, installDir = process.cwd()): Promise<UpdateRecovery> {
  let recovery: UpdateRecovery = "none";
  try { recovery = await new OTAManager().recoverAtBoot(installDir); }
  catch (error) { log.warn(`[update-recovery] automatic recovery deferred: ${(error as Error).message}`); }
  if (recovery === "rolled-back" && process.env[DESKTOP_ENV.PARENT_PID]) {
    log.info("[update-recovery] update undone; exiting so the desktop relaunches on the restored files");
    process.exit(EXIT_RELAUNCH_AFTER_ROLLBACK);
  }
  // A recovery that finished an update has just run its installs.
  try { await settlePendingDeps(log, installDir, recovery !== "finished"); }
  catch (error) { log.warn(`[update-recovery] pending dependency install not settled: ${(error as Error).message}`); }
  return recovery;
}

/**
 * Finishes a dependency install an update left behind, before anything here
 * loads a native module, and tells the user while one is still owed. Under the
 * desktop this only tells: every launch there installs before it starts the
 * server (desktop/src/reconcile-deps.ts).
 */
async function settlePendingDeps(log: BootLog, installDir: string, mayInstall: boolean): Promise<void> {
  const { inboxUpdateDepsOwed, inboxUpdateDepsSettled } = await import("./inbox/producers.js");
  if (mayInstall && !process.env[DESKTOP_ENV.PARENT_PID] && liveDepsBehind(installDir).length > 0) {
    const { syncLiveDeps } = await import("./update-live-deps.js");
    for (const dir of liveDepsBehind(installDir)) {
      log.info(`[update-recovery] finishing the dependency install an update left in ${dir}`);
      try { await syncLiveDeps(dir); }
      catch (error) { log.warn(`[update-recovery] npm install in ${dir} failed: ${(error as Error).message}`); }
    }
  }
  const owed = liveDepsBehind(installDir);
  if (owed.length === 0) return inboxUpdateDepsSettled();
  log.warn(`[update-recovery] dependencies still to install in ${owed.join(", ")}`);
  inboxUpdateDepsOwed();
}

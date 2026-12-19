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
  return recovery;
}

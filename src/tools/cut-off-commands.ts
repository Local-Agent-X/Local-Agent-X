/**
 * At start-up, tell each chat which of its background commands the last run
 * of the app was cut off from.
 *
 * The ledger (process-ledger.ts) knows them: sessions an earlier run started
 * for a chat and never saw end. Each becomes a pending notification for that
 * chat (ops/pending-notifications.ts, which keeps them on disk), read by its
 * next turn and recorded in the conversation. A command is told once, and a
 * kept program not at all: the app starts those again itself.
 *
 * Nothing is run again here. Whether a result is still wanted is the chat's
 * to decide, and a command cut off part-way is not always safe to repeat.
 */
import { createLogger } from "../logger.js";
import { pushPendingNotification } from "../ops/pending-notifications.js";
import { lastKnownRunning, takeCutOffToTell, type ProcessRecord } from "./process-ledger.js";

const logger = createLogger("tools.cut-off-commands");

/** Queue a notice for every command a chat has not been told about; returns
 *  how many. Called once as the app comes up. Never throws. */
export function reportCutOffCommands(take: () => ProcessRecord[] = takeCutOffToTell): number {
  let told = 0;
  try {
    for (const record of take()) {
      if (!record.startedBy) continue;
      const last = lastKnownRunning(record);
      pushPendingNotification(record.startedBy, {
        opId: `process-${record.sessionId}`,
        status: "cancelled",
        summary: "",
        filesChanged: [],
        task: record.command,
        completedAt: last ?? Date.now(),
        cutOff: { sessionId: record.sessionId, ...(last !== undefined ? { ranMs: last - record.startedAt } : {}) },
      });
      told++;
    }
    if (told > 0) logger.info(`${told} background command${told === 1 ? " was" : "s were"} cut off when the app last stopped; the chats that started them are told on their next turn`);
  } catch (e) {
    logger.warn(`the commands the last run was cut off from could not be reported: ${(e as Error).message}`);
  }
  return told;
}

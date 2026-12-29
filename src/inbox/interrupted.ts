// An approved call whose process ended before it reported (a restart, a
// crash). Whether it ran is not known, so it is never run again: the user is
// told, once, on the item its result would have been.
import { processAlive } from "../persistence/process-incarnation.js";
import { createLogger } from "../logger.js";
import { postApprovedResult, resultKey } from "./approvals.js";
import { inboxStore } from "./index.js";

const logger = createLogger("inbox.interrupted");

/** Report every approved call another process left unfinished. Run at boot. */
export function reportInterruptedApprovals(alive: (pid: number, incarnation: string) => boolean = processAlive): void {
  try {
    const store = inboxStore();
    for (const { item, reported } of store.running(resultKey)) {
      const by = item.runningIn as string;
      if (alive(Number.parseInt(by, 10), by)) continue;
      if (!reported && !postApprovedResult(
        item, `Your approved ${item.deferredCall?.toolName ?? "call"} was interrupted`,
        "LAX stopped while this was running, so it may or may not have run. Check before you ask for it again. LAX has not run it a second time.", true,
      )) continue;
      store.finishedRunning(item.id);
    }
  } catch (e) {
    logger.warn(`[inbox] could not look for interrupted calls: ${(e as Error).message}`);
  }
}

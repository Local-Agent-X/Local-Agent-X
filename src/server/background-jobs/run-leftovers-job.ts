import type { JobScheduler, OverlapPolicy } from "../scheduler.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("server.background-jobs");

/** Takes away what finished runs left on disk (agency/run-folders.ts): soon
 *  after a start, for the runs the last stop cut off, then once a day, while
 *  the user is idle. */
export function registerRunLeftovers(
  scheduler: JobScheduler,
  foregroundIdle: () => boolean,
  policy: { name: string; overlap: OverlapPolicy },
): void {
  scheduler.register({
    ...policy,
    intervalMs: 24 * 60 * 60 * 1000,
    startupDelayMs: 5 * 60 * 1000,
    shouldRun: foregroundIdle,
    run: async () => {
      const { sweepRunLeftovers } = await import("../../agency/run-folders.js");
      const r = await sweepRunLeftovers();
      if (r.folders > 0 || r.scratch > 0 || r.mirrors > 0) {
        logger.info(`[run-leftovers] pass: removed ${r.folders} empty work folder(s), ${r.scratch} old scratch folder(s), ${r.mirrors} mirror(s) of folders that are gone`);
      }
    },
  });
}

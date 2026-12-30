import type { JobScheduler, OverlapPolicy } from "../scheduler.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("server.background-jobs");

/** Clears the days of the signed trail older than the ones kept
 *  (threat/audit-retention.ts), once a day while the user is idle. */
export function registerAuditRetention(
  scheduler: JobScheduler,
  foregroundIdle: () => boolean,
  dataDir: string,
  policy: { name: string; overlap: OverlapPolicy },
): void {
  scheduler.register({
    ...policy,
    intervalMs: 24 * 60 * 60 * 1000,
    startupDelayMs: 10 * 60 * 1000,
    shouldRun: foregroundIdle,
    run: async () => {
      const { clearOldAuditDays } = await import("../../threat/audit-retention.js");
      const r = await clearOldAuditDays(dataDir);
      if (r.cleared.length > 0 || r.failed.length > 0) logger.info(`[audit-retention] pass: cleared=${r.cleared.length} day(s) failed=${r.failed.length}`);
    },
  });
}

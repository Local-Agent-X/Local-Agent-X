import type { JobScheduler, OverlapPolicy } from "../scheduler.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("server.background-jobs");

/** Keeps the op store from only ever growing: once a day, while the user is
 *  idle, the records of finished upkeep runs older than a week are deleted,
 *  every finished run drops its copy of the chat (the session log has it), and
 *  the media queues no bridge will send are removed (the step records hold
 *  the same images). */
export function registerOpRetention(
  scheduler: JobScheduler,
  foregroundIdle: () => boolean,
  policy: { name: string; overlap: OverlapPolicy },
): void {
  scheduler.register({
    ...policy,
    intervalMs: 24 * 60 * 60 * 1000,
    startupDelayMs: 20 * 60 * 1000,
    shouldRun: foregroundIdle,
    run: async () => {
      const { pruneFinishedUpkeepOps } = await import("../../ops/op-retention.js");
      const r = await pruneFinishedUpkeepOps();
      if (r.pruned > 0 || r.failed > 0) logger.info(`[op-retention] pass: deleted=${r.pruned} failed=${r.failed}`);
      const { dropFinishedRunsReplayedHistory } = await import("../../canonical-loop/index.js");
      const t = await dropFinishedRunsReplayedHistory();
      if (t.trimmed > 0 || t.failed > 0) {
        logger.info(`[op-retention] chat copies dropped from ${t.trimmed} finished run(s), ${Math.round(t.bytes / 1048576)} MB, failed=${t.failed}`);
      }
      const { dropUnsendableBridgeMedia } = await import("../bridge-media-forward.js");
      const m = await dropUnsendableBridgeMedia();
      if (m.dropped > 0 || m.failed > 0) {
        logger.info(`[op-retention] unsent media queues dropped from ${m.dropped} finished run(s), ${Math.round(m.bytes / 1048576)} MB, failed=${m.failed}`);
      }
    },
  });
}

import type { JobScheduler, OverlapPolicy } from "../scheduler.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("server.background-jobs");

/** Keeps the op store from only ever growing: once a day, while the user is
 *  idle, the records of finished upkeep runs older than a week are deleted,
 *  every finished run drops its copy of the chat (the session log has it), and
 *  the media queues no bridge will send are removed (the step records hold
 *  the same images). The same pass deletes the pictures kept for the chat's
 *  thumbnails 15 days after they were last looked at
 *  (tool-execution/shown-pictures.ts). */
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
      const { pruneShownPictures } = await import("../../tool-execution/shown-pictures.js");
      const p = await pruneShownPictures();
      if (p.deleted > 0 || p.failed > 0) {
        logger.info(`[op-retention] kept pictures deleted: ${p.deleted}, ${Math.round(p.bytes / 1048576)} MB, failed=${p.failed}`);
      }
    },
  });
}

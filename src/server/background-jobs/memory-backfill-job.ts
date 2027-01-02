/** The start-up walk that indexes what memory missed; backfill-gate.ts decides when it may start. */
import { createLogger } from "../../logger.js";
import { attemptBackfill, BACKFILL_BOOT_SETTLE_MS } from "./backfill-gate.js";

const logger = createLogger("server.background-jobs");

/** Index what memory missed, once the boot has settled and no turn is live. */
export function startMemoryBackfill(foregroundBusy: () => boolean, serverStartedAt: number): void {
  // Backfill scans every file and re-embeds — see decideBackfill in
  // ./backfill-gate.ts for the two contention preconditions, and why embedder
  // availability is deliberately not one of them.
  // The walk itself is what keeps the loop turning during a run; these gates
  // only decide when to start one.
  const runBackfill = async () => {
    try {
      await attemptBackfill({
        foregroundBusy,
        serverStarting: () => Date.now() - serverStartedAt < BACKFILL_BOOT_SETTLE_MS,
        retry: (ms) => { const t = setTimeout(runBackfill, ms); t.unref?.(); },
        scan: async () => {
          const { getUniversalIndex } = await import("../../memory/universal-index.js");
          const ui = getUniversalIndex();
          if (!ui) return;
          const report = await ui.backfillAll();
          logger.info(`[memory-backfill] +${report.totalChunksAdded} chunks across ${report.totalFilesScanned} files (${report.durationMs}ms)`);
        },
      });
    } catch (e) { logger.warn("[memory-backfill] failed:", (e as Error).message); }
  };
  { const t = setTimeout(runBackfill, 15_000); t.unref?.(); }
}

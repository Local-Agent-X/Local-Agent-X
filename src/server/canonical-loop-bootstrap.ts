/**
 * Production canary bootstrap for the canonical-loop.
 *
 * Lives in its own module (rather than inline in lifecycle.ts) so the test
 * suite can import it without dragging the full server transitive graph
 * (ari-kernel and friends) through the vitest resolver.
 */
import {
  setDefaultAdapterForLane,
  createAnthropicAdapter,
  sweepStaleCanonicalOpsCooperatively,
  setLaneCapConfigReader,
  startRecoveryJanitor,
  lostRegistrationAdapterFactory,
  setRenderProbe,
  setScreenshotJudge,
  recordScreenshot,
  registerWorkTreeFingerprint,
  type CanonicalLane,
  type PreviewRuntimeError,
} from "../canonical-loop/index.js";
import { reconcileCanonicalLearnedOutcomes } from "../canonical-loop/public/learned-protocols.js";
import { workTreeFingerprint } from "../agency/work-tree-fingerprint.js";
import type { LAXConfig } from "../types.js";
import { createLogger } from "../logger.js";
import type { ServerContext } from "../server-context.js";
import { holdInterruptedChats, saveUnansweredTurns, watchOrphanedChatTurns } from "../routes/chat/run-chat-turn/orphaned-turn.js";
import { restorePersistedAppBuildRuntimes } from "../tools/build-app-runtime.js";
import { noteTurnsFromBefore } from "../canonical-loop/public/interrupted-messages.js";
import { reconcilePendingProcessRelaysInBackground } from "../canonical-loop/public/process-relay.js";
import { reconcileTerminalContainerExecutions } from "../canonical-loop/public/container-recovery.js";
import { warmOpIndex } from "../ops/op-index.js";

const logger = createLogger("server.canonical-loop-bootstrap");

const ALL_LANES: CanonicalLane[] = ["interactive", "build", "ide", "background"];

/**
 * Register the default Anthropic adapter for every lane so submitted ops
 * have a factory to drive the turn loop. Without this the canonical route
 * persists the op as queued and then fails on the next microtask with
 * adapter_not_configured.
 *
 * Also starts recovery sweeps for stale canonical ops on disk: any op left
 * in `running` / `cancelling` with an expired lease (typically because
 * the prior server got SIGTERM mid-op) is routed through the
 * canonical-loop's `recoverStaleOp` primitive so it transitions to a
 * clean terminal/queued state instead of sitting orphaned forever.
 */
export function bootstrapCanonicalLoop(configReader?: () => LAXConfig, chatCtx?: () => ServerContext): void {
  // Before the server listens: a turn started from now on is this process's own,
  // and never one the last process left behind.
  noteTurnsFromBefore();
  // A chat turn the last process left running is saved into its chat when the
  // sweep below ends it (orphaned-turn.ts), so it must watch before the sweep.
  if (chatCtx) watchOrphanedChatTurns(chatCtx);
  for (const lane of ALL_LANES) {
    setDefaultAdapterForLane(lane, () => createAnthropicAdapter());
  }
  logger.info(`[canonical-loop] AnthropicAdapter registered for lanes: ${ALL_LANES.join(", ")}`);

  // The `agent` lane is deliberately NOT in ALL_LANES: an agent-spawn op always
  // registers its own per-op provider adapter (agent-runner/register-adapter.ts),
  // so a generic Anthropic lane default would be wrong for it. But the lane
  // default must still be non-empty, or a recovered agent-lane op with no per-op
  // registration (its registration died with the crashed process) has no factory
  // and queues forever (OP-4). resolveAdapterFactory already fail-closes a
  // running-recovery relaunch via attemptCount>0; this catches the remaining
  // shape — an agent op recovered from `queued` (OP-6 requeue, which consumes no
  // recovery attempt so attemptCount stays 0) — by making the lane default the
  // same fail-closed lost-registration adapter, so it finalizes running->failed
  // with a resubmit reason instead of hanging.
  setDefaultAdapterForLane("agent", lostRegistrationAdapterFactory);
  logger.info(`[canonical-loop] lost-registration fail-closed adapter registered for lane: agent`);

  // Wire the live runtime-config reader so config-driven lane caps
  // (maxInteractiveSessions) take effect and follow hot-reload. Passing the
  // reader in keeps this module free of config.ts's import-time side effects.
  if (configReader) setLaneCapConfigReader(configReader);

  // The work check-in (a worker found stuck by its tree, not a clock) needs a
  // tree fingerprint; the loop spawns no git itself, so agency's is handed in.
  registerWorkTreeFingerprint(workTreeFingerprint);

  // Wire the headless render probe: when a "done" build touched app files but no
  // open preview reported errors, the render-verify gate loads the app in a
  // hidden window. probeApp returns null on a headless server (no desktop
  // bridge), so the gate degrades to its no-probe behavior. probeApp and the
  // judge are imported lazily so this bootstrap module keeps its light static
  // graph (the test suite imports it without the provider/dispatch transitive set).
  //
  // The probe hands back ONLY what the page itself reported: that is what
  // render-verify sends to the working model as fact, and it asks no model.
  // The screenshot of a page that reported nothing is left for the
  // design-verify gate, which has the screenshot judge read it: what a vision
  // model makes of a picture is a reading, and reaches the working model as one
  // (canonical-loop/turn-loop/screenshot-reading.ts).
  setRenderProbe(async (url, appDescription, opId): Promise<PreviewRuntimeError[] | null> => {
    const { probeApp } = await import("../desktop-bridge.js");
    const result = await probeApp(url, { wantScreenshot: true });
    if (!result) return null;
    const errors: PreviewRuntimeError[] = result.errors.map((e) => ({
      kind: e.kind, message: e.message, source: e.source, line: e.line, ts: Date.now(),
    }));
    // Only when the page reported nothing: a page with real errors is sent back
    // for those first, and a reading of its screenshot beside them is noise.
    if (result.screenshotB64 && errors.length === 0) recordScreenshot(opId, result.screenshotB64, appDescription);
    return errors;
  });
  setScreenshotJudge(async (pngB64, appDescription, designSpec) => {
    const { visionVerdictForScreenshot } = await import("../tools/app-tools/vision-verify.js");
    return visionVerdictForScreenshot(pngB64, appDescription, {}, designSpec);
  });

  // Stale-op recovery sweep is a fire-and-forget — no caller waits for the
  // result. Backgrounded so server.listen() isn't gated by recovery work,
  // and using the COOPERATIVE sweep (yields every batch/time-slice) so the
  // event loop stays responsive while it runs — the blocking variant kept
  // the just-listening server unresponsive for the whole pass. Each step is
  // timed individually: this block once cost 167-216s and the aggregate
  // number hid which step was burning it. New ops submitted during the
  // sweep window are unaffected — they go through submitCanonicalOp which
  // doesn't touch lease-expired rows.
  setImmediate(async () => {
    const t = Date.now();
    const stepMs: string[] = [];
    // Each step stands alone: one that fails is logged, and those after it still
    // run. A chat held for an op waits on the sweep, whatever failed before it.
    const timed = async <T>(name: string, fallback: T, fn: () => T | Promise<T>): Promise<T> => {
      const s = Date.now();
      try { return await fn(); } catch (e) {
        logger.warn(`[canonical-loop] background step ${name} failed: ${(e as Error).message}`);
        return fallback;
      } finally { stepMs.push(`${name}=${Date.now() - s}ms`); }
    };
    try {
      // First, and in slices that yield: every step below asks the index which
      // ops are still open, and whichever asked first used to pay for the whole
      // first pass over the store in one go, on the server's one thread.
      await timed("opIndex", undefined, () => warmOpIndex());
      // Next, so that no message finds its chat free while the steps below run.
      if (chatCtx) await timed("interruptedChats", undefined, () => holdInterruptedChats());
      if (chatCtx) void timed("unansweredTurns", undefined, () => saveUnansweredTurns(chatCtx()));
      const restored = await timed("restoreAppBuildRuntimes", [], () => restorePersistedAppBuildRuntimes());
      await timed("processRelays", undefined, () => reconcilePendingProcessRelaysInBackground());
      await timed("containerExecutions", undefined, () => reconcileTerminalContainerExecutions());
      const recovered = await timed("staleOpSweep", [], () => sweepStaleCanonicalOpsCooperatively());
      await timed("interruptedWorkers", undefined, () => followWorkersInterruptedByRestart(recovered));
      const learned = await timed("learnedOutcomes", null, () => reconcileCanonicalLearnedOutcomes());
      const dt = Date.now() - t;
      if (recovered.length > 0) {
        const summary = recovered
          .map(r => `${r.opId}=${r.outcome.kind}`)
          .join(", ");
        logger.info(`[canonical-loop] background sweep recovered ${recovered.length} stale op(s) and reconciled ${learned?.committed.length ?? 0} learned outcome(s) in ${dt}ms (${stepMs.join(", ")}): ${summary}`);
      } else {
        logger.info(`[canonical-loop] background sweep completed in ${dt}ms (${stepMs.join(", ")}; restored ${restored.length} app build runtime(s), reconciled ${learned?.committed.length ?? 0} learned outcome(s), no stale ops)`);
      }
    } catch (e) {
      logger.warn(`[canonical-loop] background sweep failed: ${(e as Error).message}`);
    }
  });
  // Keep using the same lease-aware sweep after boot so a worker that dies
  // while this server remains alive cannot strand its op until a restart.
  startRecoveryJanitor();
}

/** Workers the last process was running resume on their own; their ending,
 *  which died with that process, comes from agency/interrupted-workers.ts. */
async function followWorkersInterruptedByRestart(recovered: { opId: string; outcome: { kind: string } }[]): Promise<void> {
  const { readOp } = await import("../ops/op-store.js");
  const { subscribeOpEvents, isTerminalState } = await import("../canonical-loop/index.js");
  const { followInterruptedWorkers, interruptedWorkerOf } = await import("../agency/interrupted-workers.js");
  const workers = recovered.filter((r) => r.outcome.kind === "recovered").flatMap((r) => {
    const op = readOp(r.opId);
    const worker = op && interruptedWorkerOf(op);
    return worker ? [worker] : [];
  });
  followInterruptedWorkers(workers, {
    onEnd: (opId, ended) => {
      const stop = subscribeOpEvents(opId, (e) => {
        const to = e.type === "state_changed" ? (e.body as { to?: string } | null)?.to : undefined;
        if (isTerminalState(to)) ended(to);
      });
      const now = readOp(opId)?.canonical?.state;
      if (isTerminalState(now)) ended(now);
      return stop;
    },
  });
}

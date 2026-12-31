import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { SecurityLayer } from "../../security/index.js";
import type { LAXConfig, Session, ToolDefinition } from "../../types.js";
import type { SessionStore, MemoryIndex, MemoryManager } from "../../memory/index.js";
import type { SecretsStore } from "../../secrets.js";
import type { ToolPolicy } from "../../tool-policy/index.js";
import type { CronService } from "../../cron/cron-service.js";
import type { IntegrationRegistry } from "../../integrations/index.js";
import type { AgentSync } from "../../sync/index.js";
import { JobScheduler, type OverlapPolicy } from "../scheduler.js";
import { createLogger } from "../../logger.js";
import { listActiveCanonicalOps, type ActiveCanonicalOp } from "../../canonical-loop/index.js";
import { registerCronRunner } from "./cron-runner.js";
import { registerWorkerRunnerForServer } from "./worker-runner.js";
import { registerSelfEditSurgeonForServer } from "./self-edit-surgeon-runner.js";
import { makeRunMemBg } from "./memory-bg.js";
import { makeRunMemoryHygiene } from "./memory-hygiene.js";
import { registerDreamRunnerForServer } from "./dream-check.js";
import {
  registerSkillReviewRunner,
  runSkillReviewPass,
  getSkillReviewBreakerState,
  SKILL_REVIEW_POLL_INTERVAL_MS,
} from "./skill-review.js";
import { registerFailureReviewRunner, runFailureReviewPass, type FailureReviewDeps } from "./failure-review.js";
import { registerMailWatchRunner, runMailWatchPass, MAIL_WATCH_INTERVAL_MS, type MailWatchDeps } from "./mail-watch.js";
import { runPlanReminderPass, PLAN_REMINDER_INTERVAL_MS } from "./plan-reminders.js";
import { registerTravelWatchRunner, runTravelWatchPass, TRAVEL_WATCH_INTERVAL_MS } from "./travel-watch.js";
import { toolsTagged } from "../../tool-registry.js";
import { attemptBackfill, BACKFILL_BOOT_SETTLE_MS } from "./backfill-gate.js";
import { setLearningNoticesForSession } from "../../chat-ws/state.js";
import { pendingLearningNotices } from "../../protocols/learned-review-drafting.js";
import { isLocalOnlyMode, registerLocalOnlyTeardown } from "../../local-only-policy.js";
import { JOB_TRIGGER_TICK_MS, triggerPass } from "../../agents/job-triggers.js";
import { registerMachineFacts } from "./machine-facts-job.js";
import { registerAuditRetention } from "./audit-retention-job.js";
import { registerOpRetention } from "./op-retention-job.js";
import { registerRunLeftovers } from "./run-leftovers-job.js";
import { relaunchKeptProcesses } from "../../tools/kept-process-boot.js";
import { reportCutOffCommands } from "../../tools/cut-off-commands.js";
import { resolveNpmGlobalBin } from "../../anthropic-client/cli-path.js";

const logger = createLogger("server.background-jobs");

export interface BackgroundJobsHandle {
  scheduler: JobScheduler;
}

/** Every job registered below. Adding one here is what forces its overlap
 *  policy to be declared in JOB_OVERLAP. */
export type RegisteredJobName =
  | "memory-bg"
  | "memory-hygiene"
  | "idle-workers-cleanup"
  | "memory-write-canary"
  | "dream-check"
  | "skill-review"
  | "protocol-curator"
  | "failure-review"
  | "mail-watch"
  | "plan-reminders"
  | "travel-watch"
  | "update-prepare"
  | "op-retention"
  | "audit-retention"
  | "run-leftovers"
  | "machine-facts"
  | "job-triggers";

/**
 * Overlap policy for every registered job, in one place. Not documentation —
 * each scheduler.register() call below spreads its policy out of this map (see
 * withOverlapPolicy), so the map IS the policy and cannot drift from it. Read
 * OverlapPolicy in ../scheduler.ts for what the two values mean.
 *
 * The distinction that matters: "skip" is right when the next tick is
 * EQUIVALENT to the one in flight; "self-guarded" is right when the repeated
 * tick IS the job's recovery mechanism. Seven of these reconcile single-writer
 * state — one does not.
 *
 *   memory-bg (skip)
 *     MemoryOrchestrator.runBackground + algorithmic consolidate/reflect +
 *     bitemporal purge + session summarization + atlas warm — all single-writer
 *     on the same SQLite rows. Two passes race each other; a dropped tick costs
 *     nothing because the next 6h tick redoes exactly the same reconciliation.
 *
 *   memory-hygiene (skip)
 *     Embedding-cache LRU prune, PRAGMA optimize, a WAL TRUNCATE checkpoint
 *     under a deliberately lowered busy_timeout, and >90d session archival (a
 *     file move plus a memory.db repoint). A second concurrent pass is exactly
 *     what the lowered busy_timeout exists to avoid.
 *
 *   idle-workers-cleanup (skip)
 *     An idempotent sweep by idle age. A dropped tick costs at most 10 more
 *     minutes of a worker lingering.
 *
 *   memory-write-canary (skip)
 *     It PUBLISHES a health signal (two local writes + broadcastAll);
 *     overlapping canaries corrupt the very signal they report. Bounded by
 *     tool-timeout.ts anyway, so it always settles and can never wedge its slot.
 *
 *   dream-check (SELF-GUARDED)
 *     Its lock is the `dreaming` flag in dream-state.json, and shouldDream()
 *     force-releases one stuck past 30 minutes. That recovery is inside the
 *     runner, so it only runs when a later tick actually calls triggerDream() —
 *     and the dream's canonical run carries no timeout (a middleware suspend
 *     parks the op in a non-terminal `paused`). A scheduler latch over a hung
 *     dream would make the recovery unreachable and kill consolidation until
 *     the process restarts. The un-gated tick is cheap: while a dream is
 *     legitimately running, shouldDream() reads one small JSON and returns
 *     false, so nothing overlaps but a file read.
 *
 *   skill-review (skip)
 *     The QUEUE is the durable state and survives a dropped tick — no review is
 *     lost, only deferred by one 5-minute poll. Its own timeout + abort race
 *     guarantees a pass always settles, and its exported entry point claims
 *     this same latch primitive so the two call sites cannot drift.
 *
 *   protocol-curator (skip)
 *     runCurator() performs archive/purge lifecycle transitions that two
 *     concurrent passes would race. shouldCurate() gates work to ~daily but is
 *     a CADENCE gate, not a lock: it grants no exclusion and has no recovery
 *     deadline, so it cannot stand in for the latch the way dream's lock can.
 *
 *   failure-review (skip)
 *     The one-time backfill appends past failures to the tool-usage log; two
 *     passes at once would both find a call missing and both write it, and two
 *     reviews at once would both find the same failure unreviewed and both
 *     spend a model call on it. A dropped tick costs an hour: the next one
 *     finds the same work. Each review fork settles under review-fork.ts's
 *     timeout, so a pass cannot wedge the slot.
 *
 *   travel-watch (skip)
 *     Two passes at once would both look up the same flight (a model run each)
 *     before either recorded it. A dropped tick costs ten minutes.
 *
 *   plan-reminders (skip)
 *     Reads every calendar and posts reminders keyed per event occurrence, so
 *     a second pass at once would only find them posted. A dropped tick costs
 *     five minutes; the lead time is wider than that.
 *
 *   update-prepare (skip)
 *     Builds and gates an update candidate in a worktree or extract folder;
 *     two at once would build the same version twice. A dropped tick costs 15
 *     minutes, and the pass refuses to start while one is running anyway
 *     (update-background.ts), since a click can join it.
 *
 *   op-retention (skip)
 *     Deletes the records of upkeep runs that finished over a week ago
 *     (ops/op-retention.ts), drops every finished run's copy of the chat
 *     (canonical-loop/finished-op-history.ts) and the media queues no bridge
 *     will send (server/bridge-media-forward.ts), and deletes the pictures
 *     kept for the chat's thumbnails once they are 15 days unseen
 *     (tool-execution/shown-pictures.ts). A second pass would only find them
 *     gone; a dropped tick costs a day.
 *
 *   audit-retention (skip)
 *     Clears the days of the signed trail older than the ones kept
 *     (threat/audit-retention.ts). A second pass would only find them gone; a
 *     dropped tick costs a day.
 *
 *   run-leftovers (skip)
 *     Removes the folders finished runs left empty, their scratch once it is a
 *     week old, and the mirrors of folders that are gone (agency/run-folders.ts).
 *     A second pass would only find them gone; a dropped tick costs a day.
 *
 *   machine-facts (skip)
 *     Checks what this computer allows and has installed (machine-facts/)
 *     and rewrites one JSON file. A second pass at once would run the same
 *     few version checks and write the same answer; a dropped tick costs a day.
 *
 *   mail-watch (skip)
 *     Two passes at once would both read past the same checkpoint and raise
 *     the same mail twice (the inbox key dedupes the item, not the model
 *     call). A dropped tick costs 15 minutes: the next pass reads from the
 *     same checkpoint. The fork settles under its own timeout.
 *
 *   job-triggers (skip)
 *     Looks at each personal-agent job trigger that is due (agents/job-triggers.ts).
 *     Two passes at once would both read past the same mark and start the same
 *     job twice. A dropped tick costs 30 seconds: the next pass looks again.
 */
export const JOB_OVERLAP: Record<RegisteredJobName, OverlapPolicy> = {
  "memory-bg": "skip",
  "memory-hygiene": "skip",
  "idle-workers-cleanup": "skip",
  "memory-write-canary": "skip",
  "dream-check": "self-guarded",
  "skill-review": "skip",
  "protocol-curator": "skip",
  "failure-review": "skip",
  "mail-watch": "skip",
  "plan-reminders": "skip",
  "travel-watch": "skip",
  "update-prepare": "skip",
  "op-retention": "skip",
  "audit-retention": "skip",
  "run-leftovers": "skip",
  "machine-facts": "skip",
  "job-triggers": "skip",
};

/** Name + declared policy in one spread, so a registration can never carry a
 *  name whose policy was decided somewhere else. */
function withOverlapPolicy(name: RegisteredJobName): { name: RegisteredJobName; overlap: OverlapPolicy } {
  return { name, overlap: JOB_OVERLAP[name] };
}

/**
 * Upkeep of what the agent has learned, all on the shared foreground-idle
 * gate: skill review (procedures worth keeping from recent sessions), the
 * protocol curator (catalog lifecycle and its advisory report) and the failure
 * review (what keeps going wrong across chats).
 */
function registerLearningUpkeep(scheduler: JobScheduler, foregroundIdle: () => boolean, deps: FailureReviewDeps): void {
  scheduler.register({
    ...withOverlapPolicy("skill-review"),
    // Poll often enough that a procedure is captured while the session is
    // still the user's current one; the queue is empty on most ticks, and
    // foregroundIdle keeps it off the provider key during a live turn. After
    // consecutive all-failure passes the job's own breaker stretches or parks
    // this cadence at the pass entry (skill-review-breaker.ts) — the interval
    // itself stays fixed, ticks inside a backoff window are refused there.
    intervalMs: SKILL_REVIEW_POLL_INTERVAL_MS,
    startupDelayMs: 3 * 60 * 1000,
    shouldRun: foregroundIdle,
    run: async () => {
      const r = await runSkillReviewPass();
      if (r.reviewed > 0 || r.failed > 0) {
        const b = getSkillReviewBreakerState();
        logger.info(`[skill-review] pass: reviewed=${r.reviewed} failed=${r.failed} breaker=${b.phase} streak=${b.streak}`);
      }
    },
  });

  // What keeps going wrong across chats, reviewed about once a day.
  registerFailureReviewRunner(deps);
  scheduler.register({
    ...withOverlapPolicy("protocol-curator"),
    intervalMs: 6 * 60 * 60 * 1000, // poll every 6h; shouldCurate() gates actual work to ~daily
    startupDelayMs: 10 * 60 * 1000,
    shouldRun: foregroundIdle,
    run: async () => {
      try {
        const { shouldCurate, runCurator } = await import("../../protocols/curator.js");
        if (!shouldCurate()) return;
        const r = await runCurator();
        logger.info(`[curator] pass: archived=${r.transitions.archived.length} purged=${r.transitions.purged.length} clusters=${r.clusters.length} report=${r.reportPath}`);
      } catch (e) { logger.warn("[curator]", (e as Error).message); }
    },
  });

  scheduler.register({
    ...withOverlapPolicy("failure-review"),
    // Polled hourly so a busy machine still gets an idle hour; each half
    // decides whether there is anything to do (failure-backfill.ts runs once,
    // failure-review.ts at most once a day and only for what is new).
    intervalMs: 60 * 60 * 1000,
    startupDelayMs: 15 * 60 * 1000,
    shouldRun: foregroundIdle,
    run: async () => {
      const { backfillToolFailures } = await import("./failure-backfill.js");
      await backfillToolFailures();
      const r = await runFailureReviewPass();
      if (r.reviewed > 0 || r.failed > 0) {
        logger.info(`[failure-review] pass: reviewed=${r.reviewed} proposed=${r.proposed} failed=${r.failed}`);
      }
    },
  });
}

/**
 * Prepares an available update while the user is idle, so clicking Update
 * only lands it (update-background.ts decides whether there is anything to do:
 * an update, out for its quiet period, not prepared yet, no mutation running).
 */
function registerUpdatePrepare(scheduler: JobScheduler, foregroundIdle: () => boolean, config: LAXConfig): void {
  scheduler.register({
    ...withOverlapPolicy("update-prepare"),
    intervalMs: 15 * 60 * 1000,
    startupDelayMs: 10 * 60 * 1000,
    shouldRun: foregroundIdle,
    run: async () => {
      const { prepareUpdateInBackground } = await import("../../update-background.js");
      const outcome = await prepareUpdateInBackground(config.authToken);
      if (outcome === "prepared" || outcome === "failed") logger.info(`[update-prepare] pass: ${outcome}`);
    },
  });
}


/**
 * What LAX watches for the user without being asked. New mail, triaged every
 * 15 minutes (mail-watch.ts; on by default, a per-user switch), and reminders
 * before commitments (plan-reminders.ts). Neither is on the idle gate: an
 * important email or a meeting in 30 minutes should not wait for the user to
 * stop chatting. A local-model mail pass checks idle itself (GPU).
 */
function registerWatchers(
  scheduler: JobScheduler,
  deps: Omit<MailWatchDeps, "foregroundBusy"> & { sessionStore: Pick<SessionStore, "list">; allAgentTools: ToolDefinition[] },
): void {
  const { config, dataDir, secretsStore, security, toolPolicy, sessionStore, allAgentTools } = deps;
  registerMailWatchRunner({
    config, dataDir, secretsStore, security, toolPolicy, foregroundBusy: () => isForegroundBusy(sessionStore),
  });
  scheduler.register({
    ...withOverlapPolicy("mail-watch"),
    intervalMs: MAIL_WATCH_INTERVAL_MS,
    startupDelayMs: 2 * 60 * 1000,
    run: async () => {
      const r = await runMailWatchPass();
      if (r.read > 0 || r.failed) logger.info(`[mail-watch] pass: read=${r.read} important=${r.important} failed=${r.failed}`);
    },
  });
  // Flights near departure, looked up with the read-only web tools only
  // (travel-watch.ts): chosen by what the tools are for, never by name.
  const webRead = new Set(toolsTagged("web-search", "web-read"));
  registerTravelWatchRunner({
    config, dataDir, secretsStore, security, toolPolicy,
    webTools: () => allAgentTools.filter((t) => webRead.has(t.name)),
  });
  scheduler.register({
    ...withOverlapPolicy("travel-watch"),
    intervalMs: TRAVEL_WATCH_INTERVAL_MS,
    startupDelayMs: 3 * 60 * 1000,
    run: async () => {
      try {
        const r = await runTravelWatchPass();
        if (r.looked > 0) logger.info(`[travel-watch] looked up ${r.looked} flight(s), ${r.alerts} change(s)`);
      } catch (e) { logger.warn("[travel-watch]", (e as Error).message); }
    },
  });
  // Personal-agent jobs that start when something happens: new mail, a page
  // that changed, a file in a folder (agents/job-triggers.ts). Each trigger
  // keeps its own pace; this only asks which are due.
  scheduler.register({
    ...withOverlapPolicy("job-triggers"),
    intervalMs: JOB_TRIGGER_TICK_MS,
    startupDelayMs: 60 * 1000,
    run: async () => {
      try {
        const n = await triggerPass();
        if (n > 0) logger.info(`[job-triggers] started ${n} run(s)`);
      } catch (e) { logger.warn("[job-triggers]", (e as Error).message); }
    },
  });
  // Reminders before commitments on every calendar (plan-reminders.ts).
  scheduler.register({
    ...withOverlapPolicy("plan-reminders"),
    intervalMs: PLAN_REMINDER_INTERVAL_MS,
    startupDelayMs: 60 * 1000,
    run: async () => {
      try {
        const n = await runPlanReminderPass();
        if (n > 0) logger.info(`[plan-reminders] posted ${n}`);
      } catch (e) { logger.warn("[plan-reminders]", (e as Error).message); }
    },
  });
}

/** Idle threshold (ms) below which the LLM-heavy background lane is suppressed. */
export function readBgIdleThresholdMs(): number {
  const raw = parseInt(process.env.LAX_BG_IDLE_THRESHOLD_MS ?? "", 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : 90_000;
}

/**
 * True when a user/agent/worker/cron turn wrote a session within `thresholdMs`.
 *
 * dream-check, the memory backfill, and the protocol curator all fire on
 * wall-clock timers, all hit the same provider key / rate-limit, and all lean
 * on the shared Ollama embedding CPU. Firing them mid-turn steals that budget
 * from the foreground.
 *
 * Two signals, because either alone misses a case. A session saved within the
 * threshold covers the gap between turns. A foreground op still running covers
 * the turn itself: sessions are saved when a turn ENDS, so a local-model turn
 * that runs for minutes looked idle 90s in, and skill-review started a model
 * call on the same GPU mid-turn (muse, wordy, 2026-09-17). A paused op (waiting
 * on an approval) holds no model, so it does not count.
 */
export function isForegroundBusy(
  sessionStore: Pick<SessionStore, "list">,
  thresholdMs: number = readBgIdleThresholdMs(),
  now: number = Date.now(),
  activeOps: () => Array<Pick<ActiveCanonicalOp, "lane" | "state">> = listActiveCanonicalOps,
): boolean {
  const mostRecent = sessionStore.list().reduce((max, s) => Math.max(max, s.updatedAt), 0);
  if (now - mostRecent < thresholdMs) return true;
  return activeOps().some((op) => op.lane !== "background" && FOREGROUND_WORKING.has(op.state));
}

const FOREGROUND_WORKING = new Set(["queued", "running"]);

/** The backfill scheduling gate lives in its own module (it has its own test
 *  file), but this file stays its public address — every existing importer,
 *  and backfill-gate.test.ts, resolves it through here. */
export {
  decideBackfill,
  attemptBackfill,
  BACKFILL_RETRY_MS,
  BACKFILL_BOOT_SETTLE_MS,
  type BackfillSkipReason,
  type BackfillDecision,
} from "./backfill-gate.js";

export function startBackgroundJobs(deps: {
  config: LAXConfig;
  dataDir: string;
  sessionStore: SessionStore;
  memoryIndex: MemoryIndex;
  memoryManager: MemoryManager;
  secretsStore: SecretsStore;
  security: SecurityLayer;
  toolPolicy: ToolPolicy;
  cronService: CronService;
  integrations: IntegrationRegistry;
  agentSync: AgentSync;
  allAgentTools: ToolDefinition[];
  bridgeTools: ToolDefinition[];
  getOrCreateSession: (id: string) => Session;
  saveSession: (s: Session) => Promise<void>;
}): BackgroundJobsHandle {
  const {
    config, dataDir, sessionStore, memoryIndex, memoryManager, secretsStore, security, toolPolicy,
    cronService, integrations, agentSync, allAgentTools, bridgeTools,
    getOrCreateSession, saveSession,
  } = deps;

  // Server start. Background jobs are wired as part of boot, so this is the
  // honest "the app just came up" marker the backfill gate keys on.
  const serverStartedAt = Date.now();

  const cronReportsDir = join(dataDir, "cron", "reports");
  if (!existsSync(cronReportsDir)) mkdirSync(cronReportsDir, { recursive: true });

  // Programs the owner asked to keep running (process_start keep_running)
  // come back with the app. Never throws; one that fails is logged.
  void relaunchKeptProcesses();
  // The background commands the last run was cut off from: the chats that
  // started them hear on their next turn. Never throws.
  reportCutOffCommands();
  // Where npm puts global CLIs, looked up off the event loop now, so the
  // first spawn that needs it does not stop the server to ask (cli-path.ts).
  void resolveNpmGlobalBin();

  // Foreground-idle gate shared by every LLM-heavy background job. See
  // isForegroundBusy() for why these must not contend with a live turn.
  const foregroundIdle = (): boolean => !isForegroundBusy(sessionStore);

  registerCronRunner({
    config, dataDir, memoryIndex, memoryManager, secretsStore, toolPolicy,
    cronService, integrations, allAgentTools, bridgeTools, cronReportsDir,
    getOrCreateSession, saveSession,
  });
  cronService.start();

  registerWorkerRunnerForServer({
    config, dataDir, secretsStore, security, toolPolicy, allAgentTools,
    getOrCreateSession, saveSession,
  });

  registerDreamRunnerForServer({
    config, dataDir, sessionStore, secretsStore, security, toolPolicy, allAgentTools, saveSession,
  });

  // Post-turn procedural learning. The turn-loop only ENQUEUES a review; the
  // scheduler below drains the queue, so no turn pays for its own review.
  registerSkillReviewRunner({
    config, dataDir, secretsStore, security, toolPolicy, allAgentTools,
  });
  // A review's "Learned a workflow" notice can fire while nobody is
  // connected; the chat session snapshot re-delivers the ones still pending.
  setLearningNoticesForSession(pendingLearningNotices);

  // Generic (in-loop) self_edit surgeon — last resort for providers with no
  // coding CLI. Builds its own per-worktree SecurityLayer, so no `security` dep.
  registerSelfEditSurgeonForServer({
    config, dataDir, secretsStore, toolPolicy, allAgentTools,
  });

  const scheduler = new JobScheduler();
  scheduler.register({
    ...withOverlapPolicy("memory-bg"),
    intervalMs: 6 * 60 * 60 * 1000,
    startupDelayMs: 30_000,
    run: makeRunMemBg({ dataDir, sessionStore, memoryIndex }),
  });
  scheduler.register({
    ...withOverlapPolicy("memory-hygiene"),
    // Daily upkeep nothing else owns: embedding-cache LRU prune, WAL
    // truncation, PRAGMA optimize, and >90d session archival (move-only).
    intervalMs: 24 * 60 * 60 * 1000,
    startupDelayMs: 10 * 60 * 1000,
    shouldRun: foregroundIdle,
    run: makeRunMemoryHygiene({ dataDir, sessionStore, memoryIndex }),
  });
  scheduler.register({
    ...withOverlapPolicy("idle-workers-cleanup"),
    intervalMs: 10 * 60 * 1000,
    run: async () => {
      try {
        const { cleanupIdleWorkers } = await import("../../worker-session.js");
        const n = cleanupIdleWorkers();
        if (n > 0) logger.info(`[workers] Cleaned up ${n} idle worker sessions`);
      } catch { /* ignore */ }
    },
  });

  scheduler.register({
    ...withOverlapPolicy("memory-write-canary"),
    // Cheap (two local DB writes, no LLM) — run soon after boot so a broken
    // OTA update surfaces within minutes, then keep a steady heartbeat.
    intervalMs: 30 * 60 * 1000,
    startupDelayMs: 90_000,
    run: async () => {
      const { makeRunMemoryCanary } = await import("./memory-canary.js");
      const { broadcastAll } = await import("../../chat-ws/index.js");
      await makeRunMemoryCanary({ security, toolPolicy, allAgentTools, memory: memoryIndex, broadcast: broadcastAll })();
    },
  });

  scheduler.register({
    ...withOverlapPolicy("dream-check"),
    intervalMs: 2 * 60 * 60 * 1000,
    startupDelayMs: 5 * 60 * 1000,
    shouldRun: foregroundIdle,
    run: async () => {
      const { triggerDream } = await import("../../memory/dream.js");
      // shouldDream() gates inside the runner — and force-releases a `dreaming`
      // flag stuck past 30min, which is why this job is registered
      // self-guarded: the recovery only happens if the tick reaches here.
      await triggerDream({ force: false });
    },
  });

  registerLearningUpkeep(scheduler, foregroundIdle, { config, dataDir, secretsStore, security, toolPolicy });
  registerUpdatePrepare(scheduler, foregroundIdle, config);
  registerOpRetention(scheduler, foregroundIdle, withOverlapPolicy("op-retention"));
  registerAuditRetention(scheduler, foregroundIdle, dataDir, withOverlapPolicy("audit-retention"));
  registerRunLeftovers(scheduler, foregroundIdle, withOverlapPolicy("run-leftovers"));
  registerMachineFacts(scheduler, withOverlapPolicy("machine-facts"));
  registerWatchers(scheduler, deps);

  // Backfill scans every file and re-embeds — see decideBackfill in
  // ./backfill-gate.ts for the two contention preconditions, and why embedder
  // availability is deliberately not one of them.
  // The walk itself is what keeps the loop turning during a run; these gates
  // only decide when to start one.
  const runBackfill = async () => {
    try {
      await attemptBackfill({
        foregroundBusy: () => isForegroundBusy(sessionStore),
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
  const syncCfg = agentSync.getConfig();
  if (!isLocalOnlyMode() && syncCfg.enabled && syncCfg.autoDownload) agentSync.pull().then(r => { if (r.success) logger.info(`[sync] Startup pull: ${r.message}`); }).catch(() => {});
  if (!isLocalOnlyMode()) agentSync.startHeartbeat();
  registerLocalOnlyTeardown("agent-sync", () => agentSync.stopHeartbeat());

  return { scheduler };
}

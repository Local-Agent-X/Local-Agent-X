/**
 * Starts what waited for a provider once it can run again, however that came about (a sign-in
 * here or from the phone, a key saved, another provider picked, a restart): held scheduled jobs,
 * the last turns of chats memory was not written for, and the facts of an import. Looks every
 * minute; with nothing waiting a look reads two small files.
 */
import { resolveCredential } from "../../auth/resolve.js";
import { retryHeldExtractions } from "../../memory/extraction-coalescer.js";
import type { MemoryIndex, SessionStore } from "../../memory/index.js";
import { providersHeldFor, startHeldJobs } from "../../cron/held-jobs.js";
import type { CronService } from "../../cron/cron-service.js";
import { extractImportedFacts } from "../../conversation/ingest.js";
import { createLogger } from "../../logger.js";
import { resolveProviderContext } from "../../providers/resolve-provider-context.js";
import { importedFactsAreOwed, providersWaitedFor, workWaitsNoMore } from "../../providers/waiting-work.js";
import type { SecretsStore } from "../../secrets.js";
import { getSetting } from "../../settings.js";
import type { LAXConfig } from "../../types.js";
import type { JobScheduler, OverlapPolicy } from "../scheduler.js";
import { jobCanStart } from "./job-can-start.js";

const logger = createLogger("server.waiting-work");

export interface WaitingWorkDeps {
  cronService: CronService;
  memoryIndex: MemoryIndex;
  sessionStore: Pick<SessionStore, "load">;
  secretsStore: SecretsStore;
  config: LAXConfig;
  dataDir: string;
}

/** The notice of a provider is over when it is connected, or when nothing is to run on it any more. */
async function endSettledNotices(deps: WaitingWorkDeps): Promise<void> {
  const waited = providersWaitedFor();
  if (waited.length === 0) return;
  const held = providersHeldFor(deps.cronService);
  const selected = getSetting<string>("provider") || "";
  const chosen = selected || (await resolveProviderContext(null))?.provider;
  for (const { id, by, chosen: chosenThen } of waited) {
    const isWanted = held.has(id) || chosen === id || (by === "side work" && selected === chosenThen);
    if (isWanted && await resolveCredential(id, { configOpenAIKey: deps.config.openaiApiKey }) === null) continue;
    logger.info(`[waiting-work] nothing waits for ${id} any more`);
    workWaitsNoMore(id);
  }
}

export async function startWaitingWork(deps: WaitingWorkDeps): Promise<void> {
  await startHeldJobs(deps.cronService, (job) => jobCanStart(job, deps));
  await endSettledNotices(deps);
  retryHeldExtractions({ load: (id) => deps.sessionStore.load(id), memory: deps.memoryIndex });
  if (importedFactsAreOwed() && await resolveProviderContext() !== null) await extractImportedFacts(deps.memoryIndex);
}

export function registerWaitingWork(scheduler: JobScheduler, deps: WaitingWorkDeps, named: { name: string; overlap: OverlapPolicy }): void {
  scheduler.register({ ...named, intervalMs: 60_000, startupDelayMs: 45_000, run: () => startWaitingWork(deps) });
}

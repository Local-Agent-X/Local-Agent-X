/**
 * Starts what waited for a provider once it is connected again, however that came about (a
 * sign-in here or from the phone, a key saved, the Claude CLI signing in, a restart): held
 * scheduled jobs, the last turns of chats memory was not written for, and the facts of an
 * import. Looks every minute; with nothing waiting a look reads one small file.
 */
import { retryHeldExtractions } from "../../memory/extraction-coalescer.js";
import type { MemoryIndex } from "../../memory/index.js";
import { startHeldJobs } from "../../cron/held-jobs.js";
import type { CronService } from "../../cron/cron-service.js";
import { extractImportedFacts } from "../../conversation/ingest.js";
import { createLogger } from "../../logger.js";
import { isAiConnected } from "../../providers/ai-connections.js";
import type { ProviderId } from "../../providers/provider-ids.js";
import { PROVIDERS } from "../../providers/registry.js";
import { resolveProviderContext } from "../../providers/resolve-provider-context.js";
import { importedFactsAreOwed, providersWaitedFor, workWaitsNoMore } from "../../providers/waiting-work.js";
import type { SecretsStore } from "../../secrets.js";
import type { JobScheduler, OverlapPolicy } from "../scheduler.js";

const logger = createLogger("server.waiting-work");

export interface WaitingWorkDeps {
  cronService: CronService;
  memoryIndex: MemoryIndex;
  secretsStore: SecretsStore;
  configOpenAIKey?: string;
}

export async function startWaitingWork(deps: WaitingWorkDeps): Promise<void> {
  const ctx = { secretsStore: deps.secretsStore, configOpenAIKey: deps.configOpenAIKey };
  const isConnected = (id: string): boolean => Object.hasOwn(PROVIDERS, id) && isAiConnected(id as ProviderId, ctx);
  for (const id of providersWaitedFor().filter(isConnected)) {
    logger.info(`[waiting-work] ${id} is connected again`);
    workWaitsNoMore(id);
  }
  startHeldJobs(deps.cronService, isConnected);
  retryHeldExtractions();
  if (importedFactsAreOwed() && await resolveProviderContext() !== null) await extractImportedFacts(deps.memoryIndex);
}

export function registerWaitingWork(scheduler: JobScheduler, deps: WaitingWorkDeps, named: { name: string; overlap: OverlapPolicy }): void {
  scheduler.register({ ...named, intervalMs: 60_000, startupDelayMs: 45_000, run: () => startWaitingWork(deps) });
}

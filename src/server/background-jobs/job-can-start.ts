/** Whether a scheduled job's run would find the provider it is to run on: the run's own resolution
 *  (cron-runner.ts for a mission, handler-events.ts for an agent's job), asked without running it. */
import { onChosenProvider, ProviderNotConnectedError } from "../../agent-request/unattended-provider.js";
import { resolveProvider } from "../../agent-request/resolve-provider.js";
import { scheduledAgentModel } from "../../agents/scheduled-run.js";
import type { CronJob } from "../../cron/cron-service-types.js";
import type { SecretsStore } from "../../secrets.js";
import { runForSession } from "../../session/private-session.js";
import type { LAXConfig } from "../../types.js";

export async function jobCanStart(job: CronJob, from: { config: LAXConfig; secretsStore: SecretsStore; dataDir: string }): Promise<boolean> {
  const { model, chat } = job.agent ? scheduledAgentModel(job.agent) : { model: job, chat: undefined };
  try {
    await runForSession(chat, async () =>
      onChosenProvider(await resolveProvider(from.config, from.secretsStore, from.dataDir, model?.provider || undefined, model?.model || undefined)));
    return true;
  } catch (e) {
    return !(e instanceof ProviderNotConnectedError); // anything else is the run's to report
  }
}

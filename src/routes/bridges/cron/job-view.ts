import { canonicalProviderId } from "../../../providers/provider-ids.js";
import type { CronJob } from "../../../cron/cron-service-types.js";
import { displayCopy } from "../../../session/display-copy.js";

/**
 * A job as the Missions page gets it. What its last run said is masked, as in
 * the run's history. The rest is not: the page fills its edit form from this
 * and posts it back, so a masked prompt would be saved as the job's prompt.
 */
export function cronJobView<T extends CronJob>(job: T): T {
  return {
    ...job,
    ...(job.provider === undefined ? {} : { provider: canonicalProviderId(job.provider) }),
    ...(job.lastResult === undefined ? {} : { lastResult: displayCopy(job.lastResult) }),
    ...(job.lastErrorMessage === undefined ? {} : { lastErrorMessage: displayCopy(job.lastErrorMessage) }),
  };
}

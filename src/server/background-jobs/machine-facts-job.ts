import type { JobScheduler, OverlapPolicy } from "../scheduler.js";

/** Checks what this computer allows and has installed, a minute after start
 *  and then daily, so every chat and build plans around it (machine-facts/).
 *  Not on the idle gate: it is a handful of version checks, and a plan made
 *  before the first check knows less. */
export function registerMachineFacts(scheduler: JobScheduler, policy: { name: string; overlap: OverlapPolicy }): void {
  scheduler.register({
    ...policy,
    intervalMs: 24 * 60 * 60 * 1000,
    startupDelayMs: 60 * 1000,
    run: async () => {
      const { refreshMachineFacts } = await import("../../machine-facts/index.js");
      await refreshMachineFacts();
    },
  });
}

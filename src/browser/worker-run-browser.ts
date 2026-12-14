/**
 * A worker run's browser: a profile of its own, fresh and signed out, and
 * wiped when the run ends. The owner's ruling (2026-12-13): a worker browses
 * as Claude Code's workers do, never on the user's signed-in browser, which a
 * spawned run used to inherit from the chat that started it.
 */
import { createLogger } from "../logger.js";
import { clearOwnBrowserProfile } from "./job-browser-profile.js";
import type { BrowserProfile } from "./session-owner-registry.js";

const logger = createLogger("browser.worker-run");

export function workerRunBrowserProfile(runSessionId: string): BrowserProfile {
  return { kind: "run", runId: runSessionId };
}

/** Close the run's browsers and wipe its profile; nothing of it outlives the run. */
export function endWorkerRunBrowser(runSessionId: string): void {
  void clearOwnBrowserProfile({ kind: "run", runId: runSessionId }).catch((e: Error) => {
    logger.warn(`[browser] the browser profile of run ${runSessionId} was not wiped: ${e.message}`);
  });
}

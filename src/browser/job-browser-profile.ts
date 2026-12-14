/**
 * Clearing a browser profile of its own: the one place a scheduled job's or a
 * personal agent's sign-ins are wiped. A job's for the Missions page's "Clear
 * sign-ins" and for a deleted job (CronService.delete); an agent's for "Sign
 * out of everything" in its settings and for a deleted agent. The profile is
 * the pair session-owner-registry.ts names from the owner: the CDP arm's
 * Chrome profile dir and the in-app partition. Both go, after every live
 * browser on the profile is closed. The user's signed-in profile is never
 * named here, and the dir must be exactly one entry under its kind's root
 * (browser-job-profiles, browser-agent-profiles, browser-run-profiles) or
 * nothing is removed. A worker run's is cleared when the run ends.
 */

import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { browserClearPartition } from "./bridge-client.js";
import { BridgeUnavailableError } from "./bridge-client-contract.js";
import { closeOwnProfileBrowsers } from "./instance.js";
import { holdBrowserProfileShut, ownBrowserPartition, ownBrowserProfileDir, type OwnBrowserProfile } from "./session-owner-registry.js";
import { stopChromesOnProfileDir } from "./windows-chat-chrome-runtime.js";

export function clearJobBrowserProfile(jobId: string): Promise<void> {
  return clearOwnBrowserProfile({ kind: "job", jobId });
}

export async function clearOwnBrowserProfile(profile: OwnBrowserProfile): Promise<void> {
  const dir = ownBrowserProfileDir(profile);
  // An id that sanitizes to nothing names the root itself: every owner's profile.
  const root = join(getLaxDir(), `browser-${profile.kind}-profiles`);
  if (dirname(dir) !== root) {
    throw new Error(`Refusing to clear browser profile "${dir}": not one ${profile.kind}'s profile dir`);
  }
  // Shut while it is wiped: a run still going cannot open a browser on it
  // mid-wipe (a deleted job's stays shut for good: setJobExistsCheck).
  const reopen = holdBrowserProfileShut(profile);
  try {
    await closeOwnProfileBrowsers(profile);
    // And any Chrome still on the dir that no backend holds any more: one
    // mid-launch, or one a finished run's own close is still taking down.
    await stopChromesOnProfileDir(dir);
    // Retries: on Windows a just-closed Chrome can hold its profile's files for a moment.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    try {
      await browserClearPartition(ownBrowserPartition(profile));
    } catch (error) {
      // Not under the desktop app: there is no in-app partition to clear.
      if (!(error instanceof BridgeUnavailableError)) throw error;
    }
  } finally {
    reopen();
  }
}

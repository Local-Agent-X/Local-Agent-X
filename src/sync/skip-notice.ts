// What sync leaves out, said once. A file sync must skip (a session log over the size
// cap, a path too long for git) is skipped again on every cycle, and each cycle logged
// it again: 11,442 lines in a day for one benchmark's transcripts, as errors, which
// buried everything else in the log (2026-12-13). Each skip is now logged the first time
// this process sees it, and again only when what is skipped changes (its key).

import type { Logger } from "../logger.js";

const noted = new Set<string>();

/** Logs `message` as a warning unless `key` was already logged by this process. */
export function warnFirstTime(logger: Logger, key: string, message: string): void {
  if (noted.has(key)) return;
  noted.add(key);
  logger.warn(message);
}

/** Forget what was logged (tests). */
export function resetSkipNoticesForTests(): void {
  noted.clear();
}

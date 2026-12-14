/**
 * How long a project's build and test commands take, kept between chunks so
 * the build check's limit is set by what the command has done here, and a
 * command cut off at it is blamed on the chunk only when it used to finish.
 *
 * The check used to cut every command at 180 s and send the chunk back as a
 * hang: a test suite that simply takes four minutes spent fix rounds on a
 * chunk that broke nothing (worker parity audit, 2026-12-13). Now a command
 * gets twice what it took last (180 s at least, 30 minutes at most). Cut off
 * with an earlier finish on record, it hangs where it used to finish, which
 * is the chunk's; with none, nothing says it hangs, so it is an unverified
 * check and its next run gets twice the limit it was cut at.
 *
 * Kept in this app's data folder, never in the project: the record is not the
 * project's work and must not show in its diff.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../../lax-data-dir.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("auto-build.command-timings");

export const FIRST_LIMIT_MS = 180_000;
export const LONGEST_LIMIT_MS = 30 * 60_000;

/** `passedMs`: what the command's last finished run took; `cutMs`: the limit
 *  its last cut-off run had. */
interface Timing { passedMs: number; cutMs: number }

function fileOf(project: string, command: string): string {
  const key = createHash("sha256").update(`${project}\n${command}`).digest("hex").slice(0, 32);
  return join(getLaxDir(), "auto-build", "command-timings", `${key}.json`);
}

function timingOf(project: string, command: string): Timing {
  try {
    const saved = JSON.parse(readFileSync(fileOf(project, command), "utf-8")) as Partial<Timing>;
    return { passedMs: Number(saved.passedMs) || 0, cutMs: Number(saved.cutMs) || 0 };
  } catch { return { passedMs: 0, cutMs: 0 }; } // never run here
}

function keep(project: string, command: string, timing: Timing): void {
  try {
    const file = fileOf(project, command);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(timing));
  } catch (e) {
    logger.warn(`[build-check] the timing of \`${command}\` could not be kept: ${(e as Error).message.split("\n")[0]}`);
  }
}

/** The limit for the command's next run, and the finish on record, if any. */
export function commandLimit(project: string, command: string): { limitMs: number; finishedInMs: number } {
  const { passedMs, cutMs } = timingOf(project, command);
  const limitMs = Math.min(LONGEST_LIMIT_MS, Math.max(FIRST_LIMIT_MS, 2 * passedMs, 2 * cutMs));
  return { limitMs, finishedInMs: passedMs };
}

/** A run of the command that ran to its end, whatever its exit code. */
export function noteCommandFinished(project: string, command: string, ms: number): void {
  keep(project, command, { passedMs: ms, cutMs: 0 });
}

/** A run cut off at `limitMs`. */
export function noteCommandCutOff(project: string, command: string, limitMs: number): void {
  keep(project, command, { ...timingOf(project, command), cutMs: limitMs });
}

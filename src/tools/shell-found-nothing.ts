/**
 * A lookup that finds nothing answered the question; it did not fail.
 *
 * `ls` of a folder with no files yet exits 2, `grep` with no match exits 1,
 * `test -f` of a missing file exits 1. Read as failures, they showed the owner
 * a run of red "failed bash" cards while a model download was going fine
 * (2026-12-10: the agent polled `ls models/vae/*.safetensors` before the file
 * arrived). The model still gets the exit code and the output; only the
 * verdict changes, and only when the command's last step is such a lookup and
 * its exit code is the one that means "found nothing".
 *
 * A harness check never takes this as a pass: harness-exec.ts reads
 * `found_nothing` and reports the command as failed.
 */
import { resolveRealArgv0, shellSegments, tokenizeCommand } from "../security/layer/shell-lex.js";
import type { ToolResult } from "../types.js";
import { ok } from "./result-helpers.js";

/** Each lookup's exit codes that mean "nothing there", from its manual. */
const FOUND_NOTHING_EXITS: Readonly<Record<string, readonly number[]>> = {
  grep: [1], egrep: [1], fgrep: [1], rg: [1], pgrep: [1],
  // GNU ls: 2 when a path named on the command line is missing, 1 for a subfolder it could not read.
  ls: [1, 2], find: [1], du: [1], stat: [1],
  test: [1], "[": [1], "[[": [1],
  which: [1], where: [1],
  diff: [1], cmp: [1],
};

/** What a lookup prints when the thing is not there; anything else on stderr is a real problem. */
const NOT_THERE = /no such file or directory|cannot access|cannot find|could not find|not found/i;

/** The lookup whose empty answer the exit code is, or null when the exit is a failure. */
export function foundNothingLookup(command: string, code: number, stderr: string): string | null {
  // Under pipefail the exit code can come from an earlier step of the pipe.
  if (/\bpipefail\b/.test(command)) return null;
  const segments = shellSegments(command);
  let last = segments.length - 1;
  while (last >= 0 && !segments[last].text.trim()) last--;
  if (last < 0) return null;
  // `a || ls x` ran the lookup because `a` failed; `ls x &` did not wait for it.
  if (segments[last].after === "||" || segments.slice(last + 1).some((s) => s.after === "&")) return null;
  const verb = resolveRealArgv0(tokenizeCommand(segments[last].text.trim()));
  if (!verb || !FOUND_NOTHING_EXITS[verb]?.includes(code)) return null;
  const complaints = stderr.split(/\r?\n/).filter((l) => l.trim());
  return complaints.every((l) => NOT_THERE.test(l)) ? verb : null;
}

/** A done result for a lookup that found nothing, or null when the exit is a failure. */
export function foundNothingResult(command: string, code: number, stdout: string, stderr: string, durationMs: number): ToolResult | null {
  const verb = foundNothingLookup(command, code, stderr);
  if (!verb) return null;
  const note = `[exit ${code}: \`${verb}\` found nothing. That is its answer, not a failed command.]`;
  return ok([note, stdout, stderr].filter(Boolean).join("\n"), { exit_code: code, duration_ms: durationMs, stderr: stderr || undefined, found_nothing: true });
}

/**
 * A skeptic's break, checked against its run and carried to the builder.
 *
 * A BROKEN verdict sent a chunk back on the skeptic's prose: nothing checked
 * that it had shown anything, and its probe folder was deleted before the
 * builder saw it, so the builder fixed what it understood the finding to say.
 * 161 times in 30 days a fix round closed what was found and the next review
 * found something else (worker parity audit, gap 10).
 *
 * Now a break names its probe, the command that shows it, and the run must
 * hold that call, made and answered (not refused by the harness or this
 * machine): the transcript is the harness's own record. A break whose probe
 * no call shows was not shown, and reads as a review that did not answer
 * (asked again, then owed), not as the chunk's fault. A break that is shown
 * goes to the builder with the probe's command, what it printed, and the
 * probe files the skeptic wrote.
 *
 * The probe is not run again by the harness: it is the model's command, and
 * every model-written command goes through the tool pipeline's gates.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { machineRefusalIn } from "../../tools/caged-failure-notice.js";
import { sameCommand, shellCallsOf } from "./run-shell-calls.js";
import type { SkepticVerdict } from "./skeptic.js";

export interface ProbeFile { path: string; content: string }

const OUTPUT_KEPT = 2_000;
const FILES_KEPT = 6_000;

/** The probe files the skeptic wrote, for the builder, up to FILES_KEPT characters. */
export function readProbeFiles(dir: string): ProbeFile[] {
  if (!existsSync(dir)) return [];
  const files: ProbeFile[] = [];
  let room = FILES_KEPT;
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const full = join(at, name);
      if (name === "node_modules" || room <= 0) continue;
      if (statSync(full).isDirectory()) { walk(full); continue; }
      const content = readFileSync(full, "utf-8").slice(0, room);
      room -= content.length;
      files.push({ path: relative(dir, full).replace(/\\/g, "/"), content });
    }
  };
  try { walk(dir); } catch { /* a folder it could not read holds nothing to carry */ }
  return files;
}

/** The verdict as the review takes it: a break its run shows, with that
 *  evidence for the builder, or not shown. Without the run (it ended before
 *  its transcript was kept), the verdict is taken as given. */
export function withProbeShown(
  verdict: SkepticVerdict,
  probe: string | undefined,
  transcript: readonly ChatCompletionMessageParam[] | undefined,
  files: readonly ProbeFile[],
): SkepticVerdict {
  if (verdict.status !== "broken" || !transcript) return verdict;
  const call = probe
    ? [...shellCallsOf(transcript)].reverse().find((c) => sameCommand(c.command, probe) && !c.refused && !machineRefusalIn(c.output))
    : undefined;
  if (!call) {
    return {
      status: "not-run",
      finding: `The skeptic reported a break${probe ? ` shown by \`${probe}\`` : ""}, but no call in its run ran that probe and got an answer, so nothing was shown. What it said: ${verdict.finding}`,
    };
  }
  const printed = call.output.length > OUTPUT_KEPT ? `…${call.output.slice(-OUTPUT_KEPT)}` : call.output;
  const written = files.map((f) => `--- ${f.path}\n${f.content}`).join("\n");
  return {
    ...verdict,
    finding:
      `${verdict.finding}\n\nThe probe that shows it, from the skeptic's run: \`${call.command}\`` +
      `${call.exitCode !== undefined ? ` (exit ${call.exitCode})` : ""}, which printed:\n${printed.trim() || "(nothing)"}` +
      (written ? `\n\nIts probe files (gone from the project now; write your own test from them):\n${written}` : ""),
  };
}
